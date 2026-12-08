#!/bin/bash
# Osinara production deployment orchestrator.
# Sources fixed root-owned modules and coordinates one non-retryable release attempt.
# `rollback plan` and `rollback apply` return the server to the backup of the last update
# (`osinara rollback`, plan 2026-12-08-product-fixes); without arguments it deploys an approved one.
set -Eeuo pipefail

readonly PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
ENTRYPOINT_PATH="$(readlink -f "$0")"
MODULE_DIR="$(dirname "$ENTRYPOINT_PATH")/production-deploy"
readonly ENTRYPOINT_PATH MODULE_DIR

bootstrap_require_metadata() {
  local path="$1"
  local expected="$2"
  local actual="missing"
  [[ -e "$path" && ! -L "$path" ]] && actual="$(stat -c '%u:%g:%a' "$path")"
  if [[ "$actual" != "$expected" ]]; then
    printf '%s\n' \
      "DEPLOY_PATH_PERMISSIONS_INVALID: ${path} has ${actual}; expected ${expected}" >&2
    exit 1
  fi
}

# Validate every sourced byte before root executes any deployment module.
[[ "$(id -u)" -eq 0 ]] || {
  printf '%s\n' "DEPLOY_ROOT_REQUIRED: production-deploy.sh must run as root" >&2
  exit 1
}
[[ "$ENTRYPOINT_PATH" == "/opt/osinara/bin/production-deploy.sh" ]] || {
  printf '%s\n' "DEPLOY_PATH_INVALID: production deploy entrypoint path is invalid" >&2
  exit 1
}
bootstrap_require_metadata "/opt/osinara" "0:0:750"
bootstrap_require_metadata "/opt/osinara/bin" "0:0:750"
bootstrap_require_metadata "$ENTRYPOINT_PATH" "0:0:750"
bootstrap_require_metadata "$MODULE_DIR" "0:0:750"
for module in common database release backup; do
  bootstrap_require_metadata "${MODULE_DIR}/${module}.sh" "0:0:640"
done

# Modules expose explicit release, database, backup, and recovery boundaries.
# shellcheck source=scripts/production-deploy/common.sh
source "${MODULE_DIR}/common.sh"
# shellcheck source=scripts/production-deploy/database.sh
source "${MODULE_DIR}/database.sh"
# shellcheck source=scripts/production-deploy/release.sh
source "${MODULE_DIR}/release.sh"
# shellcheck source=scripts/production-deploy/backup.sh
source "${MODULE_DIR}/backup.sh"

ROLLBACK_MODE=0
# Set once an apply starts changing the server: the journal being written, or a restored one started
# again. A failure stops the services only with it set, the journal in place and the backup not
# marked: before that nothing changed, after it the release is proven healthy.
ROLLBACK_HALT_ON_FAILURE=0

handle_failure() {
  local exit_code="$1"
  local line="$2"
  local reason="$3"
  [[ "$FAILURE_HANDLING" -eq 1 ]] && exit "$exit_code"
  FAILURE_HANDLING=1
  trap - ERR INT TERM
  set +e

  # A rollback that stopped half way starts nothing: its journal stays, and the same command
  # repeats it from the start. Bringing the services up on half-restored data is what it avoids.
  if [[ "$ROLLBACK_MODE" -eq 1 ]]; then
    # While the rollback changes the server the services may run on data a repeat restores again,
    # a signal in the health check included: they are stopped. Before that nothing changed, and once
    # the backup is marked the release is proven healthy: a repeat only drops the journal.
    if [[ "$ROLLBACK_HALT_ON_FAILURE" -eq 1 && -e "$ROLLBACK_JOURNAL" &&
          ! -e "${ROLLBACK_BACKUP_DIR}/${ROLLBACK_DONE_MARKER}" ]] && ! halt_rollback_services; then
      log_event "ROLLBACK_STOP_FAILED" "Some services may still run; stop them before repeating the rollback"
    fi
    log_event "ROLLBACK_FAILED" "Rollback stopped at line ${line}: ${reason} (exit ${exit_code})"
    exit "$exit_code"
  fi

  local status="failed"
  local code="DEPLOY_RELEASE_FAILED"
  local message="Deployment failed at line ${line}: ${reason} (exit ${exit_code})"
  if [[ "$MIGRATION_STARTED" -eq 1 ]]; then
    status="ambiguous"
    code="DEPLOY_RELEASE_AMBIGUOUS"
  elif [[ "$CURRENT_SERVICES_STOPPED" -eq 1 ]]; then
    if ! restart_current_release; then
      status="ambiguous"
      code="DEPLOY_CURRENT_RECOVERY_FAILED"
    fi
  fi

  # Candidate-only volumes are recoverable only while the current release is confirmed healthy.
  if [[ "$MIGRATION_STARTED" -eq 0 && "$CURRENT_SERVICES_STOPPED" -eq 0 ]]; then
    if ! cleanup_created_candidate_volumes; then
      status="ambiguous"
      code="DEPLOY_CANDIDATE_VOLUME_CLEANUP_FAILED"
      message="Deployment failed and an attempt-created candidate volume could not be removed"
    fi
  fi

  cleanup_incomplete_backup
  log_event "$code" "$message"
  if [[ -n "$PROPOSAL_ID" && "$TERMINAL_RECORDED" -eq 0 ]]; then
    record_proposal_result "$status" "$code" "$message"
  fi
  if [[ "$status" == "failed" ]]; then
    send_telegram_notification \
      "Не удалось установить обновление v${REQUESTED_VERSION}. Текущая версия работает. Код: ${code}"
  else
    send_telegram_notification \
      "Не удалось однозначно завершить обновление v${REQUESTED_VERSION}. Нужна проверка сервера. Код: ${code}"
  fi
  exit "$exit_code"
}

handle_signal() {
  local signal="$1"
  local exit_code=143
  [[ "$signal" == "SIGINT" ]] && exit_code=130
  handle_failure "$exit_code" "$LINENO" "received ${signal}"
}

cleanup_runtime_files() {
  [[ -n "$WORK_DIR" && -d "$WORK_DIR" ]] && rm -rf "$WORK_DIR"
}

send_success_notification() {
  local message="Обновление Мии v${REQUESTED_VERSION} успешно установлено. Код: DEPLOY_RELEASE_SUCCEEDED"
  if ! send_telegram_notification "$message"; then
    # Deployment is already terminally successful; Telegram ambiguity must not rewrite that fact.
    log_event "DEPLOY_SUCCESS_NOTIFICATION_FAILED" \
      "Release is healthy, but the success notification was not accepted by Telegram"
  fi
}

rollback_main() {
  ROLLBACK_MODE=1
  local action="${1:-}" backup_name="${2:-}" confirmation="${3:-}" current_version resuming=false
  local finished=false
  [[ ("$action" == "plan" && "$#" -eq 1) || ("$action" == "apply" && "$#" -eq 3) ]] ||
    fail "ROLLBACK_ARGUMENT_INVALID" "Use: rollback plan | rollback apply <backup> <version>"
  require_server_boundary
  require_release_environment_clean
  exec 9>"$LOCK_FILE"
  # The minute poll holds the lock for seconds; an update holds it for minutes.
  flock --wait 30 9 || fail "ROLLBACK_UPDATE_RUNNING" "An update is running; try again when it ends"
  set_current_release_paths
  select_rollback_backup
  current_version="$(jq -er '.version' "$CURRENT_MANIFEST")"
  [[ -e "$ROLLBACK_JOURNAL" ]] && resuming=true
  [[ -e "${ROLLBACK_BACKUP_DIR}/${ROLLBACK_DONE_MARKER}" ]] && finished=true
  if [[ "$action" == "plan" ]]; then
    # The phase and the mark tell the command what a repeat does: restore again, only start, or
    # only drop the journal.
    jq -nc --arg backup "${ROLLBACK_BACKUP_DIR##*/}" --arg current "$current_version" \
      --arg target "$ROLLBACK_TO_VERSION" --arg update "$ROLLBACK_FROM_VERSION" \
      --argjson resuming "$resuming" --arg phase "$ROLLBACK_PHASE" --argjson finished "$finished" \
      '{code: "ROLLBACK_PLAN", backup: $backup, currentVersion: $current, finished: $finished,
        phase: $phase, resuming: $resuming, rolledBackUpdate: $update, targetVersion: $target}'
    return 0
  fi
  # The person confirmed this backup and version; an update since then made another one newest.
  [[ "$backup_name" == "${ROLLBACK_BACKUP_DIR##*/}" ]] ||
    fail "ROLLBACK_PLAN_CHANGED" "The backup to roll back to changed since it was shown"
  [[ "$confirmation" == "$ROLLBACK_TO_VERSION" ]] ||
    fail "ROLLBACK_CONFIRMATION_MISMATCH" "The confirmation does not name v${ROLLBACK_TO_VERSION}"
  if [[ "$finished" == false ]]; then
    [[ "$ROLLBACK_PHASE" == "restored" ]] || verify_rollback_backup
    require_rollback_images
    # From here on the server is between two states until the journal goes. Set before the
    # journal: a failure once it is in place, even before it is on disk, stops the services.
    ROLLBACK_HALT_ON_FAILURE=1
    if [[ "$ROLLBACK_PHASE" != "restored" ]]; then
      write_rollback_journal restoring
      log_event "ROLLBACK_STARTED" "Returning to v${ROLLBACK_TO_VERSION} from ${ROLLBACK_BACKUP_DIR##*/}"
      stop_current_services
      compose_current up --detach --no-deps --wait postgres
      restore_rollback_databases "$ROLLBACK_BACKUP_DIR"
      restore_durable_volumes
      restore_release_files
      set_current_release_paths
      mark_rolled_back_proposal "$ROLLBACK_FROM_VERSION"
      forget_unfinished_settings_change
      write_rollback_journal restored
    fi
    # A failure stops the services again (the failure handler); the repeat only starts them.
    restart_current_release ||
      fail "ROLLBACK_START_FAILED" "v${ROLLBACK_TO_VERSION} did not become healthy"
    # Housekeeping: nothing in it may stop the release just proven healthy.
    retire_rolled_back_release || true
    mark_rollback_done
  fi
  # Done before, but for the journal: nothing is restored again.
  rm -f "$ROLLBACK_JOURNAL"
  log_event "ROLLBACK_SUCCEEDED" "The server runs v${ROLLBACK_TO_VERSION} again"
  jq -nc --arg version "$ROLLBACK_TO_VERSION" '{code: "ROLLBACK_SUCCEEDED", version: $version}'
}

main() {
  if [[ "${1:-}" == "rollback" ]]; then
    shift
    rollback_main "$@"
    return
  fi
  [[ "$#" -eq 0 ]] || fail "DEPLOY_ARGUMENT_INVALID" "The updater accepts only approved database proposals"
  require_server_boundary
  require_release_environment_clean
  exec 9>"$LOCK_FILE"
  if ! flock -n 9; then
    log_event "DEPLOY_ALREADY_RUNNING" "Another deployment process owns the lock"
    return 0
  fi
  # An unfinished rollback holds the server between two states: no update, no stale-lease repair.
  if [[ -e "$ROLLBACK_JOURNAL" ]]; then
    log_event "DEPLOY_ROLLBACK_IN_PROGRESS" "Finish the rollback with osinara rollback first"
    return 0
  fi
  WORK_DIR="$(mktemp -d "${BASE_DIR}/.deploy.XXXXXX")"
  trap cleanup_runtime_files EXIT
  set_current_release_paths
  reconcile_stale_deployments
  [[ "$STALE_DEPLOYMENT_FOUND" -eq 0 ]] || return 0
  claim_approved_proposal
  [[ "$CLAIM_FOUND" -eq 1 ]] || return 0
  require_upgrade_from_current
  download_and_validate_release "$REQUESTED_VERSION"
  recheck_claim_owner
  prepare_candidate_release
  # Only the current release's images stay before the pull: the new set plus a backup must fit.
  prune_retired_release_images 1
  pull_release_images
  recheck_claim_owner
  preflight_backup
  drain_current_turns
  stop_current_services
  create_postgres_backup
  snapshot_durable_volumes
  MIGRATION_STARTED=1
  start_candidate_release
  wait_for_health
  CANDIDATE_HEALTH_VALIDATED=1
  promote_candidate_release
  record_proposal_result "succeeded" "DEPLOY_RELEASE_SUCCEEDED" \
    "Release v${REQUESTED_VERSION} passed the production health check"
  send_success_notification
  prune_old_deploy_backups
  prune_retired_release_images
  # Last: the controller of the release just proven healthy replaces this one for the next deploy.
  install_controller_scripts
  # The command too, when the install keeps it under BIN_DIR; never fails the recorded deploy.
  update_command_binary "/usr/local/bin/osinara" "${BIN_DIR}/osinara"
  # Recorded and announced already: a failing log line must not turn into a failed deploy.
  log_event "DEPLOY_RELEASE_SUCCEEDED" "Release v${REQUESTED_VERSION} is healthy" || true
}

trap 'handle_failure "$?" "$LINENO" "command failed"' ERR
trap 'handle_signal SIGTERM' TERM
trap 'handle_signal SIGINT' INT
main "$@"
