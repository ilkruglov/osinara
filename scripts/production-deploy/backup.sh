#!/bin/bash
# Pre-migration backup and current-release recovery operations.
# Dumps both PostgreSQL databases and snapshots durable volumes after writers stop.

readonly BACKUP_RESERVE_BYTES=$((512 * 1024 * 1024))
readonly RETAINED_DEPLOY_BACKUP_COUNT=2
readonly DEPLOY_BACKUP_NAME_PATTERN='^[0-9]{8}T[0-9]{6}Z-to-v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'
readonly DURABLE_VOLUME_BINDINGS=(
  "osinara-production-google-workspace-credentials|google-workspace-credentials"
  "osinara-production-tool-environments|tool-environments"
  "osinara-production-workspace-data|workspace-data"
)
BACKUP_DURABLE_VOLUMES=()
CREATED_CANDIDATE_VOLUMES=()
CANDIDATE_HEALTH_VALIDATED=0

# Keeps the newest `retained` timestamped deploy backups (default: the last two). Before a deploy
# only the newest one matters: it is the backup of the release a failed candidate rolls back to,
# while the one before it belongs to a transition already survived. Pruning to one before the
# space check lowers the peak from three backups to two (25 сентября 2026: 3,6 + 3,3 GB on a
# 40 GB disk, and the check itself asks for the new backup twice over).
prune_old_deploy_backups() {
  local retained="${1:-$RETAINED_DEPLOY_BACKUP_COUNT}"
  [[ -d "$BACKUPS_DIR" ]] || return 0
  local -a deploy_backups=()
  local nullglob_was_enabled=0 path name remove_count index
  shopt -q nullglob && nullglob_was_enabled=1
  shopt -s nullglob

  # Timestamped deployment backups sort lexicographically; the bootstrap snapshot is pruned below.
  for path in "$BACKUPS_DIR"/*; do
    [[ -d "$path" ]] || continue
    name="${path##*/}"
    [[ "$name" =~ $DEPLOY_BACKUP_NAME_PATTERN ]] && deploy_backups+=("$path")
  done
  [[ "$nullglob_was_enabled" -eq 1 ]] || shopt -u nullglob

  remove_count=$((${#deploy_backups[@]} - retained))
  for ((index = 0; index < remove_count; index += 1)); do
    name="${deploy_backups[index]##*/}"
    rm -rf -- "${deploy_backups[index]}" ||
      fail "DEPLOY_BACKUP_RETENTION_FAILED" "Could not remove old deploy backup: ${name}"
    log_event "DEPLOY_BACKUP_PRUNED" "Removed old deploy backup: ${name}"
  done


}

compose_declares_volume() {
  local compose_path="$1"
  local logical_volume="$2"
  if [[ ! "$logical_volume" =~ ^[a-z0-9-]+$ ]]; then
    fail "DEPLOY_VOLUME_NAME_INVALID" "Logical durable volume name is invalid"
    return 1
  fi
  if [[ ! -f "$compose_path" ]]; then
    fail "DEPLOY_COMPOSE_OWNERSHIP_UNKNOWN" "Compose file is absent: ${compose_path}"
    return 1
  fi
  if [[ "$compose_path" == *.json ]]; then
    jq -e --arg name "$logical_volume" '.volumes | has($name)' "$compose_path" >/dev/null
    return
  fi
  grep -Eq "^  ${logical_volume}:([[:space:]]*\\{\\})?[[:space:]]*$" "$compose_path"
}

ensure_durable_volume() {
  local volume="$1"
  local logical_volume="$2"
  local current_owns=0 candidate_owns=0
  compose_declares_volume "$CURRENT_COMPOSE" "$logical_volume" && current_owns=1
  compose_declares_volume "$CANDIDATE_COMPOSE" "$logical_volume" && candidate_owns=1

  # Existing bytes are trusted only after the current immutable release has owned the volume.
  if docker volume inspect "$volume" >/dev/null 2>&1; then
    [[ "$current_owns" -eq 1 ]] && return 0
    [[ "$candidate_owns" -eq 1 ]] &&
      fail "DEPLOY_CANDIDATE_VOLUME_OWNERSHIP_AMBIGUOUS" \
        "Candidate durable volume already exists without current release ownership: ${volume}"
    fail "DEPLOY_VOLUME_OWNERSHIP_INVALID" "Durable volume has no Compose owner: ${volume}"
  fi

  # Missing current-owned bytes signal data loss. Only an absent, newly declared candidate is created.
  [[ "$current_owns" -eq 0 ]] ||
    fail "DEPLOY_BACKUP_VOLUME_MISSING" "Required durable volume is absent: ${volume}"
  if [[ "$candidate_owns" -eq 1 ]]; then
    if ! docker volume create "$volume" >/dev/null; then
      fail "DEPLOY_CANDIDATE_VOLUME_CREATE_FAILED" \
        "Could not create candidate durable volume: ${volume}"
      return 1
    fi
    CREATED_CANDIDATE_VOLUMES+=("$volume")
    return 0
  fi
  fail "DEPLOY_VOLUME_OWNERSHIP_INVALID" "Durable volume has no Compose owner: ${volume}"
}

cleanup_created_candidate_volumes() {
  [[ "$MIGRATION_STARTED" -eq 0 ]] || return 0
  local volume
  for volume in "${CREATED_CANDIDATE_VOLUMES[@]}"; do
    # Only names recorded after this attempt's successful `docker volume create` are eligible.
    if ! docker volume rm "$volume" >/dev/null; then
      fail "DEPLOY_CANDIDATE_VOLUME_CLEANUP_FAILED" \
        "Could not remove attempt-created candidate volume: ${volume}"
      return 1
    fi
    log_event "DEPLOY_CANDIDATE_VOLUME_CLEANED" \
      "Removed attempt-created candidate volume: ${volume}"
  done
  CREATED_CANDIDATE_VOLUMES=()
}

select_durable_volumes() {
  local binding volume logical_volume current_owns candidate_owns
  BACKUP_DURABLE_VOLUMES=()
        for binding in "${DURABLE_VOLUME_BINDINGS[@]}"; do
    IFS='|' read -r volume logical_volume <<<"$binding"
    current_owns=0
    candidate_owns=0
    compose_declares_volume "$CURRENT_COMPOSE" "$logical_volume" && current_owns=1
    compose_declares_volume "$CANDIDATE_COMPOSE" "$logical_volume" && candidate_owns=1
    [[ "$current_owns" -eq 1 || "$candidate_owns" -eq 1 ]] || continue

    if [[ "$current_owns" -eq 1 && "$candidate_owns" -eq 0 ]]; then
      fail "DEPLOY_CANDIDATE_DURABLE_VOLUME_REMOVED" "Candidate release removes a current-owned durable volume: ${volume}"
      return 1
    fi

    # Current ownership selects backup input; candidate-only ownership permits one clean bootstrap.
    ensure_durable_volume "$volume" "$logical_volume"
    [[ "$current_owns" -eq 0 ]] || BACKUP_DURABLE_VOLUMES+=("$volume")
  done
  ((${#BACKUP_DURABLE_VOLUMES[@]} > 0)) ||
    fail "DEPLOY_BACKUP_VOLUME_SET_EMPTY" "Current release owns no durable backup volumes"
}

volume_size_bytes() {
  local volume="$1"
  local output size
  output="$(docker run --rm --network none --entrypoint /usr/bin/du \
    --volume "${volume}:/data:ro" "$APP_IMAGE" -sb /data)"
  read -r size _ <<<"$output"
  [[ "$size" =~ ^[0-9]+$ ]] ||
    fail "DEPLOY_BACKUP_SIZE_INVALID" "Could not determine size for ${volume}"
  printf '%s\n' "$size"
}

preflight_backup() {
  local volume volume_bytes
  local required_bytes=0
  # The backup of the transition before the current one is no rollback target any more.
  prune_old_deploy_backups 1
  select_durable_volumes
  for volume in "${BACKUP_DURABLE_VOLUMES[@]}"; do
    volume_bytes="$(volume_size_bytes "$volume")"
    required_bytes=$((required_bytes + volume_bytes))
  done
  local database_bytes
  database_bytes="$(psql_current --command="SELECT pg_database_size('osinara');")"
  [[ "$database_bytes" =~ ^[0-9]+$ ]] ||
    fail "DEPLOY_BACKUP_SIZE_INVALID" "Could not determine PostgreSQL size"
  local workflow_database_exists workflow_database_bytes=0
  workflow_database_exists="$(psql_current --command="SELECT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'osinara_workflow');")"
  [[ "$workflow_database_exists" == "t" || "$workflow_database_exists" == "f" ]] ||
    fail "DEPLOY_BACKUP_DATABASE_STATE_INVALID" "Could not determine Workflow database state"
  if [[ "$workflow_database_exists" == "t" ]]; then
    workflow_database_bytes="$(psql_current --command="SELECT pg_database_size('osinara_workflow');")"
    [[ "$workflow_database_bytes" =~ ^[0-9]+$ ]] ||
      fail "DEPLOY_BACKUP_SIZE_INVALID" "Could not determine Workflow PostgreSQL size"
  fi
  required_bytes=$(((required_bytes + database_bytes + workflow_database_bytes) * 2 + BACKUP_RESERVE_BYTES))

  local -a disk_lines
  mapfile -t disk_lines < <(df --output=avail -B1 "$BACKUPS_DIR")
  local available_bytes="${disk_lines[${#disk_lines[@]} - 1]//[[:space:]]/}"
  [[ "$available_bytes" =~ ^[0-9]+$ ]] ||
    fail "DEPLOY_BACKUP_SPACE_INVALID" "Could not determine backup filesystem capacity"
  ((available_bytes >= required_bytes)) ||
    fail "DEPLOY_BACKUP_SPACE_INSUFFICIENT" "Backup filesystem has insufficient free space"
}

create_postgres_backup() {
  BACKUP_TEMP_DIR="$(mktemp -d "${BACKUPS_DIR}/.backup.XXXXXX")"
  compose_current exec -T postgres pg_dump --username osinara --dbname osinara \
    --format=custom --compress=1 --no-owner --no-privileges > "${BACKUP_TEMP_DIR}/postgres.dump"
  compose_current exec -T postgres pg_restore --list < "${BACKUP_TEMP_DIR}/postgres.dump" \
    > /dev/null
  local workflow_database_exists
  workflow_database_exists="$(psql_current --command="SELECT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'osinara_workflow');")"
  if [[ "$workflow_database_exists" == "t" ]]; then
    compose_current exec -T postgres pg_dump --username osinara --dbname osinara_workflow \
      --format=custom --compress=1 --no-owner --no-privileges > "${BACKUP_TEMP_DIR}/workflow-postgres.dump"
    compose_current exec -T postgres pg_restore --list < "${BACKUP_TEMP_DIR}/workflow-postgres.dump" \
      > /dev/null
  elif [[ "$workflow_database_exists" != "f" ]]; then
    fail "DEPLOY_BACKUP_DATABASE_STATE_INVALID" "Could not determine Workflow database state"
  fi
}

# 2 October 2026: the 1.8.10 deploy stopped the agent while a Ft86 turn reported its end to the
# session; the session waited 15 minutes for it, the next addressed message lost its turn and the
# owner got AGENT_MEMORY_REVIEW_BLOCKED. Ingress stops first and new turns are paused (updates keep
# landing in PostgreSQL and run after the deploy; the webhook path and the minute schedules check
# the pause), then running turns get up to five minutes, the deadline of one model call plus a
# margin; the ceiling keeps the deploy moving. A drain that cannot pause new turns or cannot read
# the running ones cancels the deploy (owner's decision, 7 November 2026): stopping blind is what
# cut the Ft86 turn.
readonly TURN_DRAIN_TIMEOUT_SECONDS=300
readonly TURN_DRAIN_POLL_SECONDS=3
readonly TURN_DRAIN_QUERY_SECONDS=20

# Seconds one drain query may take: the rest of the drain, at most TURN_DRAIN_QUERY_SECONDS, at least 1.
turn_drain_query_budget() {
  local started="$1" timeout="$2"
  local remaining=$((timeout - (SECONDS - started)))
  local budget=$((remaining < TURN_DRAIN_QUERY_SECONDS ? remaining : TURN_DRAIN_QUERY_SECONDS))
  ((budget >= 1)) || budget=1
  printf '%s' "$budget"
}

drain_current_turns() {
  local timeout="${1:-$TURN_DRAIN_TIMEOUT_SECONDS}"
  local started=$SECONDS
  local active claimed
  # From here on a failure must bring the current release back, ingress included.
  CURRENT_SERVICES_STOPPED=1
  compose_current stop telegram-ingress-worker
  if ! pause_new_turns; then
    log_event "DEPLOY_TURN_PAUSE_FAILED" "Could not pause new turns; the deploy is cancelled"
    return 1
  fi
  while true; do
    # Work claimed before the pause that is not a Workflow run yet (/code-review of 1.8.57–1.8.58),
    # read before the runs: a claim stops counting only once its run exists, so work that turns
    # into a run between the two reads is still seen by the second.
    if ! claimed="$(count_claimed_turn_work "$(turn_drain_query_budget "$started" "$timeout")")"; then
      log_event "DEPLOY_TURN_DRAIN_UNAVAILABLE" "Could not read the claimed work; the deploy is cancelled"
      resume_new_turns || log_event "DEPLOY_TURN_PAUSE_RESUME_FAILED" "New turns stay paused until the pause expires"
      return 1
    fi
    if ! active="$(count_active_workflow_runs "$(turn_drain_query_budget "$started" "$timeout")")"; then
      log_event "DEPLOY_TURN_DRAIN_UNAVAILABLE" "Could not read Workflow runs; the deploy is cancelled"
      resume_new_turns || log_event "DEPLOY_TURN_PAUSE_RESUME_FAILED" "New turns stay paused until the pause expires"
      return 1
    fi
    # A claim that read no pause had committed before the pause did (pause_new_turns waits for it),
    # so one quiet poll is enough.
    if [[ "$active" == "0" && "$claimed" == "0" ]]; then
      log_event "DEPLOY_TURNS_DRAINED" "No running turns after $((SECONDS - started)) s"
      return 0
    fi
    if (( SECONDS - started >= timeout )); then
      log_event "DEPLOY_TURN_DRAIN_TIMEOUT" "${active} Workflow runs and ${claimed} claimed items still active after $((SECONDS - started)) s"
      return 0
    fi
    sleep "$TURN_DRAIN_POLL_SECONDS"
  done
}

stop_current_services() {
  CURRENT_SERVICES_STOPPED=1
  local services
  services="$(compose_current config --services | grep -v '^postgres$')"
  local -a service_names
  mapfile -t service_names <<< "$services"
  compose_current stop "${service_names[@]}"
  # Nothing of the current release runs any more; the next one must start unpaused.
  resume_new_turns || log_event "DEPLOY_TURN_PAUSE_RESUME_FAILED" "New turns stay paused until the pause expires"
}

backup_volume() {
  local volume="$1"
  local archive="${BACKUP_TEMP_DIR}/${volume}.tar.gz"
  docker run --rm --network none --entrypoint /bin/tar \
    --volume "${volume}:/data:ro" --volume "${BACKUP_TEMP_DIR}:/backup" "$APP_IMAGE" \
    -czf "/backup/${volume}.tar.gz" -C /data .
  tar -tzf "$archive" >/dev/null
}

snapshot_durable_volumes() {
  local volume
  ((${#BACKUP_DURABLE_VOLUMES[@]} > 0)) ||
    fail "DEPLOY_BACKUP_VOLUME_SET_EMPTY" "Preflight did not select durable backup volumes"
  for volume in "${BACKUP_DURABLE_VOLUMES[@]}"; do
    backup_volume "$volume"
  done
  cp -p "$SERVER_ENV" "$AGENT_MODEL_PROVIDER_CONFIG" "$CURRENT_ENV" "$CURRENT_COMPOSE" "$CURRENT_MANIFEST" "$BACKUP_TEMP_DIR/"
  (cd "$BACKUP_TEMP_DIR" && sha256sum -- .env * > SHA256SUMS)
  local timestamp final_dir
  timestamp="$(date -u +'%Y%m%dT%H%M%SZ')"
  final_dir="${BACKUPS_DIR}/${timestamp}-to-v${REQUESTED_VERSION}"
  [[ ! -e "$final_dir" ]] ||
    fail "DEPLOY_BACKUP_DIR_EXISTS" "Final backup directory already exists"
  mv "$BACKUP_TEMP_DIR" "$final_dir"
  BACKUP_TEMP_DIR=""
}

cleanup_incomplete_backup() {
  if [[ -n "$BACKUP_TEMP_DIR" && -d "$BACKUP_TEMP_DIR" ]]; then
    rm -rf "$BACKUP_TEMP_DIR"
    BACKUP_TEMP_DIR=""
  fi
}

restart_current_release() {
  [[ -n "$CURRENT_COMPOSE" && -n "$CURRENT_ENV" ]] || return 1
  compose_current up --detach --remove-orphans --no-build --wait --wait-timeout 600 || return 1
  wait_for_health || return 1
  CURRENT_SERVICES_STOPPED=0
  resume_new_turns || log_event "DEPLOY_TURN_PAUSE_RESUME_FAILED" "New turns stay paused until the pause expires"
  return 0
}

# Rollback to the backup of the last update (plan 2026-12-08-product-fixes): the release it was
# taken before, both databases, the durable volumes and the five release files, exactly as they were
# just before that update. Everything written after it is lost; the owner is told so before it starts.
# The journal (`ROLLBACK_JOURNAL`, common.sh) names the backup and the phase: `restoring` is repeated
# from the start (every step overwrites), `restored` only starts and checks the release again, so
# nothing the restored release wrote is erased by a repeat. A backup rolled back to is marked done.
readonly ROLLBACK_RELEASE_FILES=(.env agent-model-providers.json release.env compose.installation.json osinara-deployment.json)
readonly ROLLBACK_DONE_MARKER="rolled-back"
ROLLBACK_BACKUP_DIR=""
ROLLBACK_TO_VERSION=""
ROLLBACK_FROM_VERSION=""
ROLLBACK_APP_IMAGE=""
ROLLBACK_PHASE=""
ROLLBACK_VOLUMES=()

# The newest deploy backup, or the one an interrupted rollback named, with its phase.
select_rollback_backup() {
  local name="" path candidate
  if [[ -e "$ROLLBACK_JOURNAL" ]]; then
    name="$(sed -n 1p "$ROLLBACK_JOURNAL")"
    ROLLBACK_PHASE="$(sed -n 2p "$ROLLBACK_JOURNAL")"
    [[ "$name" =~ $DEPLOY_BACKUP_NAME_PATTERN && -d "${BACKUPS_DIR}/${name}" &&
       ("$ROLLBACK_PHASE" == "restoring" || "$ROLLBACK_PHASE" == "restored") ]] ||
      fail "ROLLBACK_JOURNAL_INVALID" "The interrupted rollback names no deploy backup or phase"
  else
    for path in "$BACKUPS_DIR"/*; do
      candidate="${path##*/}"
      [[ -d "$path" && "$candidate" =~ $DEPLOY_BACKUP_NAME_PATTERN ]] || continue
      [[ -z "$name" || "$candidate" > "$name" ]] && name="$candidate"
    done
    [[ -n "$name" ]] || fail "ROLLBACK_BACKUP_MISSING" "There is no deploy backup to roll back to"
    [[ ! -e "${BACKUPS_DIR}/${name}/${ROLLBACK_DONE_MARKER}" ]] ||
      fail "ROLLBACK_ALREADY_DONE" "The server was already rolled back to this backup"
  fi
  ROLLBACK_BACKUP_DIR="${BACKUPS_DIR}/${name}"
  ROLLBACK_FROM_VERSION="${name##*-to-v}"
  ROLLBACK_TO_VERSION="$(jq -er '.version' "${ROLLBACK_BACKUP_DIR}/osinara-deployment.json")" ||
    fail "ROLLBACK_BACKUP_INVALID" "The backup carries no release manifest"
  require_semver "$ROLLBACK_TO_VERSION"
  ROLLBACK_APP_IMAGE="$(jq -er '.images.app' "${ROLLBACK_BACKUP_DIR}/osinara-deployment.json")" ||
    fail "ROLLBACK_BACKUP_INVALID" "The backup manifest names no application image"
}

# On disk before the next step: after a power loss a `restoring` read back in place of `restored`
# would restore the backup again over what the started release had written.
write_rollback_journal() {
  printf '%s\n%s\n' "${ROLLBACK_BACKUP_DIR##*/}" "$1" > "${ROLLBACK_JOURNAL}.tmp"
  sync -- "${ROLLBACK_JOURNAL}.tmp"
  mv -f "${ROLLBACK_JOURNAL}.tmp" "$ROLLBACK_JOURNAL"
  sync -- "$BASE_DIR"
}

# The backup is marked before the journal goes, both on disk: a backup rolled back to is never
# offered again, even after a power loss.
mark_rollback_done() {
  date -u +'%Y-%m-%dT%H:%M:%SZ' > "${ROLLBACK_BACKUP_DIR}/${ROLLBACK_DONE_MARKER}"
  sync -- "${ROLLBACK_BACKUP_DIR}/${ROLLBACK_DONE_MARKER}" "$ROLLBACK_BACKUP_DIR"
}

# The whole set is checked before anything changes: the five files, both databases and an archive for
# every durable volume the backup's own Compose declares, each listed in SHA256SUMS and matching it.
# Only those volumes are restored: an archive outside the list never empties a volume.
verify_rollback_backup() {
  local name binding volume logical declared
  local -a listed=()
  [[ -f "${ROLLBACK_BACKUP_DIR}/SHA256SUMS" ]] ||
    fail "ROLLBACK_BACKUP_INCOMPLETE" "The backup has no SHA256SUMS"
  mapfile -t listed < <(sed -E 's/^[0-9a-f]{64}  //' "${ROLLBACK_BACKUP_DIR}/SHA256SUMS")
  require_listed() {
    local wanted="$1" entry
    for entry in "${listed[@]}"; do [[ "$entry" == "$wanted" ]] && return 0; done
    fail "ROLLBACK_BACKUP_INCOMPLETE" "The backup does not list ${wanted}"
  }
  for name in "${ROLLBACK_RELEASE_FILES[@]}" postgres.dump workflow-postgres.dump; do
    require_listed "$name"
  done
  ROLLBACK_VOLUMES=()
  for binding in "${DURABLE_VOLUME_BINDINGS[@]}"; do
    volume="${binding%%|*}"
    logical="${binding#*|}"
    declared=0
    compose_declares_volume "${ROLLBACK_BACKUP_DIR}/compose.installation.json" "$logical" ||
      declared=$?
    # Only a clear «not declared» skips a volume; an unreadable Compose file is no backup.
    [[ "$declared" -ne 1 ]] || continue
    [[ "$declared" -eq 0 ]] ||
      fail "ROLLBACK_BACKUP_INVALID" "The backup's Compose file does not say which volumes it has"
    require_listed "${volume}.tar.gz"
    ROLLBACK_VOLUMES+=("$volume")
  done
  # A deploy backup always holds a volume (`DEPLOY_BACKUP_VOLUME_SET_EMPTY`): none means no backup.
  ((${#ROLLBACK_VOLUMES[@]} > 0)) ||
    fail "ROLLBACK_BACKUP_INVALID" "The backup's Compose file declares no durable volume"
  (cd "$ROLLBACK_BACKUP_DIR" && sha256sum --check --quiet --strict SHA256SUMS) >/dev/null ||
    fail "ROLLBACK_BACKUP_CORRUPT" "The backup does not match its checksums"
}

# The images of the release the backup was taken from: kept locally, or pulled by digest.
require_rollback_images() {
  local image
  while IFS= read -r image; do
    docker image inspect "$image" >/dev/null 2>&1 || docker pull --quiet "$image" >/dev/null ||
      fail "ROLLBACK_IMAGES_UNAVAILABLE" "The image of v${ROLLBACK_TO_VERSION} is neither here nor downloadable: ${image}"
  done < <(jq -r '.images | to_entries[] | .value' "${ROLLBACK_BACKUP_DIR}/osinara-deployment.json")
}

# A volume is emptied before its archive is unpacked: a file written only by the newer release
# would otherwise stay.
restore_durable_volumes() {
  local volume
  for volume in "${ROLLBACK_VOLUMES[@]}"; do
    docker run --rm --network none --entrypoint /bin/sh \
      --volume "${volume}:/data" --volume "${ROLLBACK_BACKUP_DIR}:/backup:ro" "$ROLLBACK_APP_IMAGE" \
      -c 'find /data -mindepth 1 -delete && tar -xzf "/backup/$1" -C /data' sh "${volume}.tar.gz" ||
      fail "ROLLBACK_VOLUME_RESTORE_FAILED" "Could not restore volume ${volume}"
  done
}

restore_release_files() {
  local name mode
  for name in "${ROLLBACK_RELEASE_FILES[@]}"; do
    mode="$(stat -c '%a' "${ROLLBACK_BACKUP_DIR}/${name}")"
    install -o root -g root -m "$mode" "${ROLLBACK_BACKUP_DIR}/${name}" "${BASE_DIR}/${name}.rollback.$$" &&
      mv -f "${BASE_DIR}/${name}.rollback.$$" "${BASE_DIR}/${name}" ||
      fail "ROLLBACK_FILE_RESTORE_FAILED" "Could not restore ${name}"
  done
}

# A settings change the release taken back left unfinished: its bytes no longer match the restored
# `.env` and model config, and its recovery would write them over.
forget_unfinished_settings_change() {
  rm -f -- "${BASE_DIR}/.model-config.transaction"
}

# After the restored release is up: the images only the release taken back used, then its directory
# (left in place, the next update's image pruning would keep its images and drop the running ones).
# Housekeeping, like that pruning: a failure is logged and the rollback stands.
retire_rolled_back_release() {
  [[ "$ROLLBACK_FROM_VERSION" != "$ROLLBACK_TO_VERSION" ]] || return 0
  local retired="${RELEASES_DIR}/v${ROLLBACK_FROM_VERSION}" path ref
  [[ -d "$retired" ]] || return 0
  declare -A kept=()
  while IFS= read -r ref; do kept["$ref"]=1; done < <(release_image_refs_from_env "$GLOBAL_RELEASE_ENV")
  for path in "$RELEASES_DIR"/*/; do
    [[ "${path%/}" == "$retired" ]] && continue
    while IFS= read -r ref; do kept["$ref"]=1; done < <(release_image_refs_from_env "${path}release.env")
  done
  while IFS= read -r ref; do
    [[ -n "${kept[$ref]+kept}" ]] && continue
    docker image inspect "$ref" >/dev/null 2>&1 || continue
    docker image rm "$ref" >/dev/null 2>&1 ||
      log_event "ROLLBACK_IMAGE_KEPT" "Could not remove an image of v${ROLLBACK_FROM_VERSION}"
  done < <(release_image_refs_from_env "${retired}/release.env")
  rm -rf -- "$retired" ||
    log_event "ROLLBACK_RELEASE_DIRECTORY_KEPT" "Could not remove the directory of v${ROLLBACK_FROM_VERSION}"
}

# After a failed rollback nothing but PostgreSQL runs. Every failure is returned rather than left to
# errexit: the failure handler calls this with errexit off.
halt_rollback_services() {
  local services service
  local -a service_names=()
  services="$(compose_current config --services)" || return 1
  while IFS= read -r service; do
    [[ -n "$service" && "$service" != "postgres" ]] && service_names+=("$service")
  done <<< "$services"
  ((${#service_names[@]} > 0)) || return 0
  compose_current stop "${service_names[@]}" || return 1
}
