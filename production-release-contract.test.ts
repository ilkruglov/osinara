/**
 * Production release and deployment contract tests.
 *
 * Constructs covered:
 * - Container-only first-party Docker targets and OCI provenance labels.
 * - Digest-only production Compose wiring, migration ordering, and isolation boundaries.
 * - Main-only GHCR release workflow with pinned actions and artifact attestations.
 * - Server-only deployment locking, validation, backup, status, and notification flow.
 * - Root-owned systemd polling units and required production environment documentation.
 * - The exact production jq security predicate accepts only the intended resolved Compose surface.
 */
import { execFileSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  executeComposeSecurityPredicate,
  resolvedComposeSecurityFixture,
} from "./production-release-contract-fixtures.js";

const projectRoot = new URL("./", import.meta.url);

function readProjectFile(path: string): string {
  return readFileSync(new URL(path, projectRoot), "utf8");
}

function readDeployScripts(): { combined: string; files: Array<{ path: string; source: string }> } {
  const moduleDirectory = new URL("scripts/production-deploy/", projectRoot);
  const paths = [
    "scripts/production-deploy.sh",
    ...readdirSync(moduleDirectory)
      .filter((name) => name.endsWith(".sh"))
      .sort()
      .map((name) => `scripts/production-deploy/${name}`),
  ];
  const files = paths.map((path) => ({ path, source: readProjectFile(path) }));
  return { combined: files.map(({ source }) => source).join("\n"), files };
}

function service(compose: string, name: string, nextName: string): string {
  const start = compose.indexOf(`\n  ${name}:\n`);
  const end = compose.indexOf(`\n  ${nextName}:\n`, start + 1);
  expect(start, `${name} service is absent`).toBeGreaterThanOrEqual(0);
  expect(end, `${nextName} service boundary is absent`).toBeGreaterThan(start);
  return compose.slice(start, end);
}

describe("production container contract", () => {
  it("publishes six container-only first-party targets with OCI provenance", () => {
    const dockerfile = readProjectFile("Dockerfile");
    const entrypoint = readProjectFile("scripts/docker-entrypoint.sh");

    for (const target of [
      "runtime",
      "sandbox-runtime",
      "sandbox-runner",
      "sandbox-egress-proxy",
      "edge",
      "memory-embedding",
    ]) {
      expect(dockerfile).toContain(` AS ${target}`);
    }
    expect(dockerfile).toContain("ARG OCI_SOURCE");
    expect(dockerfile).toContain("ARG OCI_VERSION");
    expect(dockerfile).toContain("ARG OCI_REVISION");
    expect(dockerfile).toContain('org.opencontainers.image.source="${OCI_SOURCE}"');
    expect(dockerfile).toContain('org.opencontainers.image.version="${OCI_VERSION}"');
    expect(dockerfile).toContain('org.opencontainers.image.revision="${OCI_REVISION}"');
    expect(dockerfile).toContain("COPY infra/nginx.conf /etc/nginx/nginx.conf");
    expect(dockerfile).toContain(
      "FROM node:24-bookworm-slim@sha256:cb4e8f7c443347358b7875e717c29e27bf9befc8f5a26cf18af3c3dec80e58c5",
    );
    expect(dockerfile).toContain(
      "FROM nginx:1.29-alpine@sha256:5616878291a2eed594aee8db4dade5878cf7edcb475e59193904b198d9b830de",
    );
    // The Codex subscription gateway image was retired in 1.8.11.
    expect(dockerfile).not.toContain("cli-proxy");

    // Eve 0.40.0 serves built output but still bundles authored modules during `eve start`.
    const runtime = dockerfile.slice(dockerfile.indexOf(" AS runtime"));
    expect(runtime).toContain("COPY --from=build /app/.runtime ./.runtime");
    expect(runtime).toContain("COPY --from=build /app/agent ./agent");
    const labArtifact =
      "COPY --from=build /app/services/skill-lab/.output ./services/skill-lab/.output";
    expect(runtime).toContain(labArtifact);
    expect(runtime.replace(labArtifact, "")).not.toMatch(
      /COPY --from=build \/app\/(scripts|services)\b/,
    );
    expect(entrypoint).toContain("node .runtime/scripts/migrate.js");
    expect(entrypoint).toContain("node .runtime/scripts/validate-model-provider-config.js");
    expect(entrypoint).not.toContain("npm run migrate");
    // 2 October 2026: `npm run start` (78 MB) and the `eve start` parent (355 MB, idle after start)
    // held half of the agent's memory. Sandboxes are prepared by a one-shot step, then the built
    // server is the container's process.
    expect(entrypoint).toContain("node .runtime/scripts/prewarm-sandboxes.js");
    expect(entrypoint).toContain(
      'exec node --max-old-space-size="$heap_mb" .output/server/index.mjs',
    );
    expect(entrypoint).not.toContain("npm run start");
    expect(entrypoint.indexOf("prewarm-sandboxes.js")).toBeLessThan(
      entrypoint.indexOf('exec node --max-old-space-size="$heap_mb"'),
    );
    // Without `eve start` nothing else ends a server that never becomes healthy (Codex review).
    expect(entrypoint).toMatch(
      /node \.runtime\/scripts\/startup-watchdog\.js &\n(?:  #[^\n]*\n)*  heap_mb=/u,
    );
    // A bounded heap: without it V8 kept ~1 GB of garbage under the load run (3 October 2026).
    // AGENT_HEAP_MB raises it for a bigger installation; 512 stays the default.
    expect(entrypoint).toContain('heap_mb="${AGENT_HEAP_MB-512}"');
    expect(entrypoint).toContain('[ "$heap_mb" -ge 128 ] && [ "$heap_mb" -le 16384 ]');
    expect(readProjectFile("package.json")).toContain("scripts/startup-watchdog.ts");
    expect(readProjectFile("package.json")).toContain("scripts/prewarm-sandboxes.ts");
  });

  it("installs the vendored Eve fork as a copy in build and production stages", () => {
    const dockerfile = readProjectFile("Dockerfile");

    expect(dockerfile.match(/COPY vendor \.\/vendor\n/g)).toHaveLength(2);
    expect(dockerfile.match(/COPY package\.json package-lock\.json \.npmrc \.\/\n/g)).toHaveLength(
      2,
    );
    expect(readProjectFile(".npmrc")).toContain("install-links=true");
    expect(dockerfile).not.toContain("postinstall");
  });

  it("pins the official Russian root CA inside the sandbox runtime", () => {
    const dockerfile = readProjectFile("Dockerfile");
    const certificate = new X509Certificate(
      readProjectFile("infra/certificates/russian-trusted-root-ca.crt"),
    );

    expect(certificate.subject).toContain("CN=Russian Trusted Root CA");
    expect(certificate.issuer).toBe(certificate.subject);
    expect(certificate.ca).toBe(true);
    expect(certificate.verify(certificate.publicKey)).toBe(true);
    expect(certificate.fingerprint256).toBe(
      "D2:6D:2D:02:31:B7:C3:9F:92:CC:73:85:12:BA:54:10:35:19:E4:40:5D:68:B5:BD:70:3E:97:88:CA:8E:CF:31",
    );
    expect(dockerfile).toContain(
      "COPY infra/certificates/russian-trusted-root-ca.crt /usr/local/share/ca-certificates/russian-trusted-root-ca.crt",
    );
    expect(dockerfile).toContain("update-ca-certificates");
  });

  it("uses only required digest references and one shared app image", () => {
    const compose = readProjectFile("compose.production.yaml");

    expect(compose).toContain("name: osinara-production\n");
    expect(compose).not.toMatch(/^\s+build:/m);
    expect(compose).not.toMatch(/^\s+-\s+\.\.?\//m);
    expect(compose).not.toMatch(/:\s*\.\.?\//m);

    const requiredImages = [
      "OSINARA_APP_IMAGE",
      "SANDBOX_RUNTIME_IMAGE",
      "OSINARA_SANDBOX_RUNNER_IMAGE",
      "OSINARA_SANDBOX_EGRESS_PROXY_IMAGE",
      "OSINARA_EDGE_IMAGE",
      "OSINARA_MEMORY_EMBEDDING_IMAGE",
    ];
    for (const image of requiredImages) {
      expect(compose).toContain(`image: \${${image}:?`);
    }
    expect(compose.match(/image: \$\{OSINARA_APP_IMAGE:\?/g)).toHaveLength(4);
    // The subscription gateway left compose on 2 October 2026; its image stays in the manifest for
    // one more release only because the installed controller still requires the key.
    expect(compose).not.toContain("cli-proxy");
    expect(compose).toContain("SANDBOX_RUNTIME_IMAGE: ${SANDBOX_RUNTIME_IMAGE:?");
    // Only migrate holds the owner connection; the agent and the embedding worker run as the
    // DML-only application role.
    expect(compose.match(/DATABASE_URL: \$\{DATABASE_URL:\?/g)).toHaveLength(1);
    expect(service(compose, "migrate", "memory-embedding-worker")).toContain(
      "DATABASE_URL: ${DATABASE_URL:?",
    );
    expect(compose.match(/ DATABASE_URL: \$\{APP_DATABASE_URL:\?/g)).toHaveLength(2);
    expect(compose.match(/APP_DATABASE_URL: \$\{APP_DATABASE_URL:\?/g)).toHaveLength(1);
    expect(compose).not.toContain("DATABASE_URL: postgresql://");
  });

  it("gates the agent on migration and keeps stable state and ingress", () => {
    const compose = readProjectFile("compose.production.yaml");
    const agent = service(compose, "agent", "migrate");
    const migrate = service(compose, "migrate", "memory-embedding-worker");
    const edge = service(compose, "edge", "sandbox-runtime-image");

    expect(agent).toContain("migrate:\n        condition: service_completed_successfully");
    expect(agent).toContain('command: ["start-after-migration"]');
    expect(migrate).toContain('restart: "no"');
    expect(migrate).toContain('entrypoint: ["npm", "run", "migrate:runtime"]');
    expect(agent).toContain("healthcheck:");
    expect(agent).toContain("retries: 72");
    expect(edge).toContain("healthcheck:");
    expect(edge).toContain('"127.0.0.1:8082:80"');

    for (const volume of [
      "postgres-data",
      "memory-embedding-model-e5",
      "google-workspace-credentials",
      "sandbox-data",
      "tool-environments",
      "workspace-data",
    ]) {
      const physicalName = `osinara-production-${volume}`;
      expect(compose).toMatch(new RegExp(`  ${volume}:\\n    name: ${physicalName}\\n`));
    }
    for (const network of ["app-network", "sandbox-control", "sandbox-egress"]) {
      expect(compose).toMatch(
        new RegExp(
          `  ${network}:\\n(?:    internal: true\\n)?    name: osinara-production-${network}\\n`,
        ),
      );
    }
  });

  it("bounds production container logs in every service", () => {
    const compose = readProjectFile("compose.production.yaml");

    expect(compose).toContain("x-bounded-json-logs: &bounded-json-logs");
    expect(compose).toContain('max-size: "20m"');
    expect(compose).toContain('max-file: "5"');
    expect(compose.match(/logging: \*bounded-json-logs/g)).toHaveLength(10);
  });

  it("limits Docker control to the runner and tunes pinned TEI for one CPU", () => {
    const compose = readProjectFile("compose.production.yaml");
    const agent = service(compose, "agent", "migrate");
    const runner = service(compose, "sandbox-runner", "sandbox-egress-proxy");

    expect(compose.match(/\/var\/run\/docker\.sock/g)).toHaveLength(2);
    expect(agent).not.toContain("/var/run/docker.sock");
    expect(agent).toContain("google-workspace-credentials:/app/google-workspace-credentials");
    expect(agent).not.toContain("/app/.eve/.workflow-data");
    expect(agent).not.toContain("workflow-data:/app/.workflow-data");
    expect(runner).toContain("/var/run/docker.sock:/var/run/docker.sock");
    expect(runner).not.toContain("google-workspace-credentials");
    expect(runner).toContain("      - sandbox-control");
    expect(runner).not.toContain("      - sandbox-egress");
    expect(compose).toContain(
      "pgvector/pgvector:pg17@sha256:d2ef61f42ef767baa5a1475393303cc235bcd92febd9d7014eddb48b41f3bad0",
    );
    // The embedder is our image since 1.8.21: the pinned TEI router is its base in the Dockerfile.
    expect(readProjectFile("Dockerfile")).toContain(
      "FROM ghcr.io/huggingface/text-embeddings-inference:cpu-1.9@sha256:ad950d30878eceb72aaf32024d26fa2b1d04a75304fa0b4776b49aa1941fea07 AS memory-embedding",
    );
    expect(compose).toContain("    image: ${OSINARA_MEMORY_EMBEDDING_IMAGE:?");
    expect(compose).toContain("    cpus: 1.0\n");
    expect(compose).toContain('      OMP_NUM_THREADS: "1"\n');
    expect(compose).toContain('      - "1"\n      - --max-client-batch-size');
    expect(compose).not.toContain("--model-id");
  });
});

describe("release workflow contract", () => {
  it("tests PR, develop, and main with the exact Compose suite", () => {
    const workflow = readProjectFile(".github/workflows/ci-release.yaml");

    expect(workflow).toContain("workflow_dispatch:");
    expect(workflow).toContain("pull_request:");
    expect(workflow).toContain("develop");
    expect(workflow).toContain("main");
    // The test image comes from the layer cache under the name compose.test.yaml gives its services,
    // so `up` runs the exact suite without a second build.
    expect(workflow).toContain("tags: osinara-test-suite:local");
    expect(workflow).toContain("target: test");
    expect(workflow).toContain(
      "docker compose -f compose.test.yaml up --abort-on-container-exit --exit-code-from tests",
    );
    expect(readProjectFile("compose.test.yaml")).toContain("image: osinara-test-suite:local");
    // Images build beside the tests; the release waits for both and for the version check.
    expect(workflow).toContain("needs: [test, version, images]");
    expect(workflow).toContain("cancel-in-progress: ${{ github.ref != 'refs/heads/main' }}");
    // Tests run on every push and PR; the release itself starts only by hand.
    expect(workflow).toContain(
      "github.ref == 'refs/heads/main' && github.event_name == 'workflow_dispatch'",
    );
    expect(workflow).not.toContain("github.event_name == 'push' ||");
  });

  it("publishes fixed GHCR names with immutable action revisions and attestations", () => {
    const workflow = readProjectFile(".github/workflows/ci-release.yaml");
    expect(workflow).toContain("github.repository == 'ilkruglov/osinara'");
    expect(workflow).not.toContain("fork-app:");
    const actionUses = [...workflow.matchAll(/uses:\s+([^\s]+)/g)].map((match) => match[1]);

    expect(actionUses.length).toBeGreaterThan(0);
    for (const action of actionUses) {
      expect(action).toMatch(/@[0-9a-f]{40}$/);
    }
    for (const image of [
      "osinara-app",
      "osinara-sandbox-runtime",
      "osinara-sandbox-runner",
      "osinara-sandbox-egress-proxy",
      "osinara-edge",
      "osinara-memory-embedding",
    ]) {
      expect(workflow).toContain(`ghcr.io/ilkruglov/${image}`);
    }
    expect(workflow.match(/actions\/attest@/g)).toHaveLength(10);
    expect(workflow).toContain("packages: write");
    expect(workflow).toContain("attestations: write");
    expect(workflow).toContain("id-token: write");
    expect(workflow).not.toMatch(/secrets\.(?!GITHUB_TOKEN)[A-Z0-9_]+/);
  });

  it("requires a new semver and emits the strict digest manifest as release assets", () => {
    const workflow = readProjectFile(".github/workflows/ci-release.yaml");

    expect(workflow).toContain("RELEASE_VERSION_ALREADY_EXISTS");
    expect(workflow).toContain("schemaVersion");
    expect(workflow).toContain("commitSha");
    expect(workflow).toContain("composeSha256");
    expect(workflow).toContain("sha256sum compose.production.yaml");
    expect(workflow).toContain("osinara-deployment.json");
    expect(workflow).toContain("compose.production.yaml");
    expect(workflow).toContain("gh release create");
    expect(workflow).toContain("--draft");
    expect(workflow).toContain("RELEASE_NOTES_MISSING");
    expect(workflow).toContain('RELEASE_NOTES_FILE="docs/releases/v${VERSION}.txt"');
    expect(workflow).toMatch(
      /gh release create "\$TAG"[\s\S]*?--notes-file "\$RELEASE_NOTES_FILE"/,
    );
    expect(workflow).toContain('--target "$GITHUB_SHA"');
    expect(workflow).toContain("gh release upload");
    // v1.8.52 (26 October 2026): the upload right after create did not find the new draft yet.
    expect(workflow).toMatch(
      /gh release create[\s\S]*?gh release view "\$TAG"[\s\S]*?RELEASE_DRAFT_NOT_VISIBLE[\s\S]*?gh release upload/u,
    );
    expect(workflow).toContain("--clobber");
    expect(workflow).toContain("gh release edit");
    expect(workflow).toContain("--draft=false");
    expect(workflow).toContain("--latest");
    expect(workflow).toContain(".immutable == true");
    expect(workflow).not.toContain("git push origin");
    expect(workflow).not.toContain("ssh");
  });

  // Codex review, 6 November 2026: a re-run of an old failed release run published its older
  // version as the latest release, and the update checker reads /releases/latest.
  it("never publishes a version that is not newer than the latest release", () => {
    const workflow = readProjectFile(".github/workflows/ci-release.yaml");
    const versionJob = workflow.slice(
      workflow.indexOf("  version:"),
      workflow.indexOf("  images:"),
    );
    const publish = workflow.slice(
      workflow.indexOf("Create or resume draft and upload exact assets"),
    );

    for (const step of [versionJob, publish]) {
      expect(step).toContain('gh api "repos/${GITHUB_REPOSITORY}/releases/latest" --jq .tag_name');
      expect(step).toContain("RELEASE_VERSION_NOT_NEWER");
      expect(step).toContain("sort -V");
    }
    // The publish re-checks right before it marks the release latest: another may have come out meanwhile.
    expect(publish.indexOf("RELEASE_VERSION_NOT_NEWER")).toBeLessThan(
      publish.indexOf("--draft=false --latest"),
    );
  });

  it("resumes a draft that has no tag yet and refuses one tagged on another commit", () => {
    // GitHub creates a release's tag when the release is published: a draft left by a failed
    // upload has none, and fetching it failed the resume before it reached the upload.
    const workflow = readProjectFile(".github/workflows/ci-release.yaml");
    const start = workflow.indexOf("          RESUME_DRAFT=false\n");
    // The `fi` of the outer `if`, at the step's own indentation.
    const end = workflow.indexOf("\n          fi\n", workflow.indexOf("without a resumable draft"));
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const script = workflow
      .slice(start, end + "\n          fi\n".length)
      .split("\n")
      .map((line) => line.replace(/^ {10}/u, ""))
      .join("\n");
    const bin = mkdtempSync(join(tmpdir(), "osinara-release-resume-"));
    try {
      const commit = "a".repeat(40);
      const draft = JSON.stringify({ isDraft: true, tagName: "v1.2.3", targetCommitish: commit });
      writeFileSync(
        join(bin, "gh"),
        `#!/bin/sh\n[ "$FAKE_GH_STATUS" = 0 ] || exit "$FAKE_GH_STATUS"\nprintf '%s' '${draft}'\n`,
      );
      writeFileSync(
        join(bin, "git"),
        [
          "#!/bin/sh",
          'case "$1" in',
          '  ls-remote) exit "$FAKE_TAG_STATUS" ;;',
          '  fetch) [ "$FAKE_TAG_STATUS" = 0 ] || { echo "no such remote ref" >&2; exit 128; } ;;',
          '  rev-parse) printf "%s\\n" "$FAKE_TAG_COMMIT" ;;',
          "esac",
          "",
        ].join("\n"),
      );
      chmodSync(join(bin, "gh"), 0o755);
      chmodSync(join(bin, "git"), 0o755);
      const resume = (tagStatus: number, tagCommit: string, releaseStatus = 0) =>
        spawnSync("bash", ["-c", `set -euo pipefail\n${script}\necho "RESUME=$RESUME_DRAFT"`], {
          encoding: "utf8",
          env: {
            FAKE_GH_STATUS: String(releaseStatus),
            FAKE_TAG_COMMIT: tagCommit,
            FAKE_TAG_STATUS: String(tagStatus),
            GITHUB_REPOSITORY: "owner/repo",
            GITHUB_SHA: commit,
            PATH: `${bin}:${process.env.PATH ?? ""}`,
            TAG: "v1.2.3",
          },
        });

      // `git ls-remote --exit-code` answers 2 when no ref matches.
      expect(resume(2, "").stdout).toContain("RESUME=true");
      expect(resume(0, commit).stdout).toContain("RESUME=true");
      const elsewhere = resume(0, "b".repeat(40));
      expect(elsewhere.status).not.toBe(0);
      expect(elsewhere.stderr).toContain("RELEASE_DRAFT_TAG_MISMATCH");
      // A lookup that failed for another reason proves nothing about the tag.
      const unreachable = resume(128, "");
      expect(unreachable.status).not.toBe(0);
      expect(unreachable.stderr).toContain("RELEASE_TAG_LOOKUP_FAILED");

      // No release found: a new one is made only when the tag is known to be absent.
      expect(resume(2, "", 1).stdout).toContain("RESUME=false");
      const tagged = resume(0, commit, 1);
      expect(tagged.status).not.toBe(0);
      expect(tagged.stderr).toContain("RELEASE_VERSION_ALREADY_EXISTS");
      const unknown = resume(128, "", 1);
      expect(unknown.status).not.toBe(0);
      expect(unknown.stderr).toContain("RELEASE_TAG_LOOKUP_FAILED");
    } finally {
      rmSync(bin, { force: true, recursive: true });
    }
  });

  it("fails the publish step when the published release is not immutable", () => {
    // The step's own last lines, run with a `gh` that answers like GitHub: a successful answer
    // whose release is mutable must fail the job, as the installer's `jq -e` refuses it later.
    const workflow = readProjectFile(".github/workflows/ci-release.yaml");
    const start = workflow.indexOf(
      'gh release edit "$TAG" --repo "$GITHUB_REPOSITORY" --draft=false',
    );
    expect(start).toBeGreaterThan(0);
    const script = workflow
      .slice(start)
      .split("\n")
      .map((line) => line.replace(/^ {10}/u, ""))
      .join("\n");
    const bin = mkdtempSync(join(tmpdir(), "osinara-release-check-"));
    try {
      const gh = join(bin, "gh");
      writeFileSync(gh, '#!/bin/sh\n[ "$1" = api ] && printf "%s" "$FAKE_RELEASE"\nexit 0\n');
      chmodSync(gh, 0o755);
      const publish = (release: object) =>
        spawnSync("bash", ["-c", `set -euo pipefail\n${script}`], {
          encoding: "utf8",
          env: {
            FAKE_RELEASE: JSON.stringify(release),
            GITHUB_REPOSITORY: "owner/repo",
            PATH: `${bin}:${process.env.PATH ?? ""}`,
            TAG: "v1.2.3",
          },
        });
      const published = { draft: false, id: 7, immutable: true, prerelease: false };

      expect(publish(published).status).toBe(0);
      for (const broken of [{ immutable: false }, { draft: true }, { prerelease: true }]) {
        const outcome = publish({ ...published, ...broken });
        expect(outcome.status, JSON.stringify(broken)).not.toBe(0);
        expect(outcome.stderr).toContain("RELEASE_METADATA_INVALID");
      }
    } finally {
      rmSync(bin, { force: true, recursive: true });
    }
  });

  it("publishes and verifies the standalone installer CLI with its SHA-256 sidecar", () => {
    const workflow = readProjectFile(".github/workflows/ci-release.yaml");
    const dockerfile = readProjectFile("Dockerfile");

    expect(dockerfile).toContain("build-provider-installer-cli.sh");
    expect(dockerfile).toContain("AS installer-cli-artifact");
    expect(workflow).toContain("--target installer-cli-artifact");
    expect(workflow).toContain('--output "type=local,dest=${ARTIFACT_DIR}"');
    expect(workflow).toContain("osinara-linux-x64");
    expect(workflow).toContain("osinara-linux-x64.sha256");
    expect(workflow).toContain("osinara-installation.tar.gz");
    expect(workflow).toContain("install.sh");
    expect(workflow).toContain("INSTALLATION_ARCHIVE_SHA256");
    expect(workflow).toContain("sha256sum --check osinara-linux-x64.sha256");
    expect(workflow).toMatch(
      /gh release upload[\s\S]*?osinara-linux-x64[\s\S]*?osinara-linux-x64\.sha256/u,
    );
    expect(workflow).toContain(
      '["compose.production.yaml", "install.sh", "osinara-deployment.json", "osinara-installation.tar.gz", "osinara-linux-x64", "osinara-linux-x64.sha256"]',
    );
  });
});

describe("server deployment contract", () => {
  it("loads every controller module in production order without global collisions", () => {
    expect(() =>
      execFileSync(
        "bash",
        [
          "-c",
          [
            "set -euo pipefail",
            "source scripts/production-deploy/common.sh",
            "source scripts/production-deploy/database.sh",
            "source scripts/production-deploy/release.sh",
            "source scripts/production-deploy/backup.sh",
          ].join("; "),
        ],
        { cwd: projectRoot },
      ),
    ).not.toThrow();
  });

  it("is locked, source-independent, digest-strict, and backup-first", () => {
    const { combined: script, files } = readDeployScripts();

    expect(script).toContain("flock -n");
    expect(script).toContain("software_update_proposals");
    expect(script).toContain("fm.role = 'owner'");
    expect(script).toContain("service_completed_successfully");
    expect(script).toContain("ghcr.io/ilkruglov/osinara-app@sha256:");
    expect(script).toContain("pg_dump");
    expect(script).toContain("backup_volume");
    expect(script).toContain("preflight_backup");
    expect(script).toContain("prune_old_deploy_backups");
    expect(script).toContain("prune_retired_release_images");
    expect(script).toContain("pg_restore --list");
    expect(script).toContain("tar -tzf");
    expect(script).toContain("restart_current_release");
    expect(script).toContain("127.0.0.1:8082/eve/v1/health");
    expect(script).not.toMatch(/git\s+(pull|fetch|checkout)/);
    expect(script).not.toMatch(/docker\s+(compose\s+)?build/);
    const main = readProjectFile("scripts/production-deploy.sh");
    expect(main.indexOf("prune_old_deploy_backups")).toBeGreaterThan(
      main.indexOf("promote_candidate_release"),
    );
    expect(main.indexOf("pull_release_images")).toBeLessThan(
      main.indexOf("create_postgres_backup"),
    );
    expect(main.indexOf("stop_current_services")).toBeLessThan(
      main.indexOf("create_postgres_backup"),
    );
    expect(main.indexOf("stop_current_services")).toBeLessThan(
      main.indexOf("snapshot_durable_volumes"),
    );
    const backup = readProjectFile("scripts/production-deploy/backup.sh");
    expect(backup).toContain('compose_current stop "${service_names[@]}"');
    expect(main.lastIndexOf("record_proposal_result")).toBeLessThan(
      main.lastIndexOf("prune_retired_release_images"),
    );
    for (const file of files) {
      expect(file.source.split("\n").length, `${file.path} exceeds 500 lines`).toBeLessThanOrEqual(
        500,
      );
      expect(file.source.startsWith("#!/bin/bash"), `${file.path} has no shell header`).toBe(true);
    }
  });

  it("updates installed releases and records all terminal proposal states", () => {
    const { combined: script } = readDeployScripts();
    const main = readProjectFile("scripts/production-deploy.sh");

    expect(script).not.toContain("--initial");
    for (const status of ["deploying", "succeeded", "failed", "ambiguous"]) {
      expect(script).toContain(status);
    }
    expect(script).toContain("send_telegram_notification");
    expect(script).toContain("TELEGRAM_BOT_TOKEN");
    expect(script).not.toContain("api.telegram.org/bot${TELEGRAM_BOT_TOKEN}");
    expect(script).toContain("deployment_lease_token");
    expect(script).toContain("deployment_lease_expires_at");
    expect(script).toContain("DEPLOY_STALE_LEASE_AMBIGUOUS");
    expect(script).toContain("trap 'handle_signal SIGTERM' TERM");
    expect(script).toContain("trap 'handle_signal SIGINT' INT");
    expect(main.lastIndexOf('record_proposal_result "succeeded"')).toBeLessThan(
      main.lastIndexOf("send_success_notification"),
    );
    expect(main).toContain("DEPLOY_SUCCESS_NOTIFICATION_FAILED");
  });

  it("binds Compose bytes and validates the resolved root-RCE surface", () => {
    const { combined: script } = readDeployScripts();

    expect(script).toContain("composeSha256");
    expect(script).toContain(".immutable == true");
    expect(script).toContain("sha256sum");
    expect(script).toContain("config --images");
    expect(script).toContain("config --format json");
    expect(script).toContain("DEPLOY_COMPOSE_SERVICE_SET_INVALID");
    expect(script).toContain("DEPLOY_COMPOSE_IMAGE_SET_INVALID");
    expect(script).toContain("DEPLOY_COMPOSE_SECURITY_INVALID");
    expect(script).toContain("privileged");
    expect(script).toContain("network_mode");
    expect(script).toContain("logging.driver");
    expect(script).toContain("/var/run/docker.sock");
    expect(script).toContain("/opt/osinara/agent-model-providers.json");
    expect(script).toContain(".read_only == true");
  });

  it("executes the exact resolved-Compose security predicate fail-closed", () => {
    const valid = resolvedComposeSecurityFixture();
    expect(() => executeComposeSecurityPredicate(valid)).not.toThrow();

    // `volumes_from` must not bypass the exact mount allowlist through another service.
    const inheritedRunnerVolumes = structuredClone(valid) as {
      services: Record<string, { volumes_from?: string[] }>;
    };
    inheritedRunnerVolumes.services.agent!.volumes_from = ["sandbox-runner"];
    expect(() => executeComposeSecurityPredicate(inheritedRunnerVolumes)).toThrow();

    const unsafe = structuredClone(valid) as { services: Record<string, { volumes?: unknown[] }> };
    unsafe.services["memory-embedding-worker"]!.volumes = [
      {
        source: "/",
        target: "/host",
        type: "bind",
      },
    ];
    expect(() => executeComposeSecurityPredicate(unsafe)).toThrow();

    // The reranker left in 1.8.14; a release bringing its volume back is not approved.
    const withReranker = structuredClone(valid) as {
      services: Record<string, { volumes?: unknown[] }>;
    };
    withReranker.services["memory-reranker"] = {
      ...structuredClone(withReranker.services["memory-embedding-worker"]!),
      volumes: [{ source: "memory-reranker-model-minilm", target: "/data", type: "volume" }],
    };
    expect(() => executeComposeSecurityPredicate(withReranker)).toThrow();
  });

  it("rejects environment image injection, downgrade, and incomplete installed state", () => {
    const { combined: script } = readDeployScripts();
    const example = readProjectFile(".env.example");

    expect(example).toContain("DATABASE_URL=\n");
    for (const variable of [
      "OSINARA_APP_IMAGE",
      "SANDBOX_RUNTIME_IMAGE",
      "OSINARA_SANDBOX_RUNNER_IMAGE",
      "OSINARA_SANDBOX_EGRESS_PROXY_IMAGE",
      "OSINARA_EDGE_IMAGE",
      "OSINARA_MEMORY_EMBEDDING_IMAGE",
    ]) {
      expect(example).not.toContain(`${variable}=`);
      expect(script).toContain(variable);
    }
    expect(script).toContain("DEPLOY_RELEASE_ENV_EXPORTED");
    expect(script).toContain("version_is_greater");
    expect(script).toContain("DEPLOY_DOWNGRADE_FORBIDDEN");
    expect(script).toContain("DEPLOY_CURRENT_RELEASE_INVALID");
    expect(script).toContain("compose.installation.json");
    expect(script).toContain("mktemp -d");
    expect(script).toContain("promote_candidate_release");
  });

  it("requires exact root ownership and safe pre-migration recovery", () => {
    const { combined: script } = readDeployScripts();

    expect(script).toContain("DEPLOY_PATH_PERMISSIONS_INVALID");
    expect(script).toContain("0:0:600");
    expect(script).toContain("global_owner");
    expect(script).toContain("HAVING count(*) = 1");
    expect(script).toContain("MIGRATION_STARTED");
    expect(script).not.toContain("osinara-production-memory-embedding-model-e5 \\");
    expect(script).not.toContain("osinara-production-sandbox-data \\");
  });

  it("installs a persistent root timer without embedding secrets", () => {
    const serviceUnit = readProjectFile("infra/systemd/osinara-deploy.service");
    const timerUnit = readProjectFile("infra/systemd/osinara-deploy.timer");

    expect(serviceUnit).toContain("User=root");
    expect(serviceUnit).toContain("EnvironmentFile=/opt/osinara/.env");
    expect(serviceUnit).toContain("ExecStart=/opt/osinara/bin/production-deploy.sh");
    expect(serviceUnit).toMatch(/TimeoutStartSec=\d+min/);
    expect(timerUnit).toContain("OnUnitActiveSec=1min");
    expect(timerUnit).toContain("Persistent=true");
  });

  it("documents required runtime configuration without release image variables", () => {
    const example = readProjectFile(".env.example");

    expect(example).toContain("DATABASE_URL=\n");
    expect(example).not.toContain("OSINARA_APP_IMAGE=");
  });
});
