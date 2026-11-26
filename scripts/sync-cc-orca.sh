#!/usr/bin/env bash
# Mirror the lightweight runtime-only subset of labs-cc-railway-orchestrator
# into the companion cc-orca repo (used by both local CLI and GitHub Actions).
#
# Usage:
#   ./scripts/sync-cc-orca.sh [--target <owner/repo|url>] [--dry-run]
set -euo pipefail

TARGET_REPO="${CC_ORCA_TARGET_REPO:-2ndcortex-labs/cc-orca}"
DRY_RUN=0

while [ $# -gt 0 ]; do
  case "$1" in
    --target)
      TARGET_REPO="${2:?Missing value for --target}"
      shift 2
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    -h|--help)
      echo "Usage: sync-cc-orca.sh [--target <owner/repo|url>] [--dry-run]"
      exit 0
      ;;
    *)
      echo "ERROR: Unknown option: $1" >&2
      exit 2
      ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
SOURCE_SHA="$(git -C "${REPO_ROOT}" rev-parse --short HEAD 2>/dev/null || echo 'local')"

case "${TARGET_REPO}" in
  http://*|https://*|ssh://*|git@*|/*)
    REMOTE_URL="${TARGET_REPO}"
    ;;
  *)
    TARGET_CLEAN="${TARGET_REPO%.git}"
    if [ -n "${CC_ORCA_SYNC_TOKEN:-}" ]; then
      REMOTE_URL="https://x-access-token:${CC_ORCA_SYNC_TOKEN}@github.com/${TARGET_CLEAN}.git"
    else
      REMOTE_URL="https://github.com/${TARGET_CLEAN}.git"
    fi
    ;;
esac

WORK_DIR="$(mktemp -d)"
trap 'rm -rf "${WORK_DIR}"' EXIT

if ! git clone "${REMOTE_URL}" "${WORK_DIR}/target" >/dev/null 2>&1; then
  # Empty brand-new repo fallback
  git init -b main "${WORK_DIR}/target" >/dev/null 2>&1
  git -C "${WORK_DIR}/target" remote add origin "${REMOTE_URL}"
fi

# Ensure branch is main
if ! git -C "${WORK_DIR}/target" rev-parse --verify main >/dev/null 2>&1; then
  git -C "${WORK_DIR}/target" checkout -b main >/dev/null 2>&1
fi

# Wipe tracked files (preserving .git) so removed files stay pruned
find "${WORK_DIR}/target" -mindepth 1 -maxdepth 1 ! -name '.git' -exec rm -rf {} +

mkdir -p "${WORK_DIR}/target/.agents/skills" "${WORK_DIR}/target/scripts"

cp "${REPO_ROOT}/templates/orca-runtime/AGENTS.md" "${WORK_DIR}/target/AGENTS.md"
cp "${REPO_ROOT}/templates/orca-runtime/README.md" "${WORK_DIR}/target/README.md"
cp -R "${REPO_ROOT}/.agents/skills/cc-orchestrator-operate-claude-worker" \
  "${WORK_DIR}/target/.agents/skills/"

for f in \
  load-env.sh \
  gsm-fetch.mjs \
  derive-token.sh \
  mcp-call.sh \
  mcp-bridge.sh \
  mcp-config.sh \
  send-and-wait.sh \
  wait-for-claude.sh \
  request-feedback.sh \
  orderbook.sh \
  orca-docs.sh \
  fleet-discover.sh \
  cc-init.sh \
  org-profile.sh; do
  cp -p "${REPO_ROOT}/scripts/${f}" "${WORK_DIR}/target/scripts/${f}"
done

git -C "${WORK_DIR}/target" add -A
if git -C "${WORK_DIR}/target" diff --cached --quiet; then
  echo "[sync-cc-orca] No changes to sync to ${TARGET_REPO}."
  exit 0
fi

if [ "${DRY_RUN}" = "1" ]; then
  echo "[sync-cc-orca] DRY RUN — changes staged for ${TARGET_REPO}:"
  git -C "${WORK_DIR}/target" status --short
  exit 0
fi

if [ -n "${GITHUB_ACTIONS:-}" ]; then
  git -C "${WORK_DIR}/target" config user.name "cc-orca-sync[bot]"
  git -C "${WORK_DIR}/target" config user.email "cc-orca-sync[bot]@users.noreply.github.com"
fi

git -C "${WORK_DIR}/target" commit -m "Sync cc-orca runtime from labs-cc-railway-orchestrator@${SOURCE_SHA}" >/dev/null
git -C "${WORK_DIR}/target" push -u origin main
echo "[sync-cc-orca] Synced ${TARGET_REPO} from ${SOURCE_SHA}."
