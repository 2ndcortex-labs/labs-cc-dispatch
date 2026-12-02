#!/usr/bin/env bash
# Fresh-machine & shift preflight helper for cc-super operators.
# Verifies local tools, optionally creates the non-secret roster pointer profile
# (~/.config/cce-orchestrator/orgs/<roster>.env), checks gcloud/GSM or SCL_* env auth,
# and tests super-docs git reachability — never prints any secret values.
#
# Usage:
#   ./scripts/super-preflight.sh [--roster <roster>] [--gcp-project <project-id>] [--slug <crew-slug>]
set -euo pipefail

export PATH="/workspace/.onboarding/bin:${HOME}/.local/bin:/opt/homebrew/bin:/usr/local/bin:${PATH}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

ORG_ARG=""
GCP_PROJECT_ARG=""
SLUG_ARG=""

while [ $# -gt 0 ]; do
  case "$1" in
    --roster|--fleet|--org)
      ORG_ARG="${2:?Missing value for $1}"
      shift 2
      ;;
    --gcp-project)
      GCP_PROJECT_ARG="${2:?Missing value for --gcp-project}"
      shift 2
      ;;
    --slug)
      SLUG_ARG="${2:?Missing value for --slug}"
      shift 2
      ;;
    -h|--help)
      echo "Usage: super-preflight.sh [--roster <roster>] [--gcp-project <project-id>] [--slug <crew-slug>]"
      exit 0
      ;;
    *)
      echo "ERROR: Unknown option: $1" >&2
      exit 2
      ;;
  esac
done

ISSUES=0
note_ok() { echo "  [OK] $1"; }
note_warn() { echo "  [ACTION NEEDED] $1"; ISSUES=$((ISSUES + 1)); }

echo "=== cc-super Preflight ==="

# 1. Core CLI runtimes
if command -v node >/dev/null 2>&1; then
  NODE_MAJOR="$(node -p "process.versions.node.split('.')[0]" 2>/dev/null || echo 0)"
  if [ "${NODE_MAJOR}" -ge 22 ] 2>/dev/null; then
    note_ok "node $(node -v)"
  else
    note_warn "node $(node -v) found, but Node.js >= 22 is required."
  fi
else
  note_warn "node not found — install Node.js >= 22 (e.g. brew install node)."
fi

for bin in git curl; do
  if command -v "${bin}" >/dev/null 2>&1; then
    note_ok "${bin} installed"
  else
    note_warn "${bin} not found — install ${bin}."
  fi
done

# 2. Ensure non-secret org pointer profile exists if --org and --gcp-project were supplied
CONFIG_HOME="${CCE_ORCHESTRATOR_CONFIG_DIR:-${HOME}/.config/cce-orchestrator}"
if [ -n "${ORG_ARG}" ]; then
  export SCL_ORG="${ORG_ARG}"
  ORG_PROFILE_FILE="${CONFIG_HOME}/orgs/${ORG_ARG}.env"
  if [ ! -f "${ORG_PROFILE_FILE}" ] && [ -n "${GCP_PROJECT_ARG}" ]; then
    mkdir -p "${CONFIG_HOME}/orgs"
    chmod 700 "${CONFIG_HOME}" "${CONFIG_HOME}/orgs" 2>/dev/null || true
    cat <<EOF_PROFILE > "${ORG_PROFILE_FILE}"
# Non-secret roster pointer created by super-preflight.sh
SCL_ORG=${ORG_ARG}
SCL_GCP_PROJECT=${GCP_PROJECT_ARG}
SCL_GCLOUD_CONFIG=cce-${ORG_ARG}
SCL_GSM_ROLE=operator
EOF_PROFILE
    chmod 600 "${ORG_PROFILE_FILE}" 2>/dev/null || true
    if [ ! -f "${CONFIG_HOME}/current-org" ]; then
      printf '%s\n' "${ORG_ARG}" > "${CONFIG_HOME}/current-org"
      chmod 600 "${CONFIG_HOME}/current-org" 2>/dev/null || true
    fi
    note_ok "Created non-secret roster profile: ${ORG_PROFILE_FILE}"
  elif [ -f "${ORG_PROFILE_FILE}" ]; then
    note_ok "Roster profile present: ${ORG_PROFILE_FILE}"
  fi
fi

# 3. Check operator credentials via load-env.sh (GSM or direct SCL_* env vars)
HAS_DIRECT_ENV=0
if [ -n "${SCL_CF_DOMAIN:-}" ] && [ -n "${SCL_CF_ACCESS_CLIENT_ID:-}" ] && [ -n "${SCL_CF_ACCESS_CLIENT_SECRET:-}" ] \
  && { [ -n "${SCL_MCP_BASE_SECRET:-}" ] || [ -n "${SCL_MCP_BEARER_TOKEN:-}" ]; }; then
  HAS_DIRECT_ENV=1
fi

if [ "${HAS_DIRECT_ENV}" -eq 0 ]; then
  if ! command -v gcloud >/dev/null 2>&1; then
    note_warn "gcloud CLI not found (required for Google Secret Manager). Install gcloud CLI or export SCL_* operator env vars."
  else
    GCLOUD_CFG="${SCL_GCLOUD_CONFIG:-}"
    if [ -n "${ORG_ARG}" ] && [ -z "${GCLOUD_CFG}" ]; then
      GCLOUD_CFG="cce-${ORG_ARG}"
    fi
    if [ -n "${GCLOUD_CFG}" ] && ! gcloud config configurations describe "${GCLOUD_CFG}" >/dev/null 2>&1; then
      gcloud config configurations create "${GCLOUD_CFG}" --no-activate >/dev/null 2>&1 || true
      if [ -n "${GCP_PROJECT_ARG}" ]; then
        gcloud --configuration="${GCLOUD_CFG}" config set project "${GCP_PROJECT_ARG}" >/dev/null 2>&1 || true
      fi
    fi
    ACTIVE_ACCT="$(gcloud ${GCLOUD_CFG:+--configuration="${GCLOUD_CFG}"} auth list --filter=status:ACTIVE --format='value(account)' 2>/dev/null | head -n 1 || true)"
    if [ -z "${ACTIVE_ACCT}" ]; then
      note_warn "gcloud is not signed in${GCLOUD_CFG:+ for configuration '${GCLOUD_CFG}'}. Run: gcloud ${GCLOUD_CFG:+--configuration=${GCLOUD_CFG} }auth login"
    else
      note_ok "gcloud authenticated (${ACTIVE_ACCT}${GCLOUD_CFG:+ · config=${GCLOUD_CFG}})"
    fi
  fi
fi

# Attempt to load operator env safely (without leaking secrets)
if [ "${ISSUES}" -eq 0 ]; then
  if (
    cd "${REPO_ROOT}"
    # shellcheck disable=SC1091
    source ./scripts/load-env.sh >/dev/null 2>&1
    ./scripts/cc-init.sh --mode operate --skip-cli --skip-validate >/dev/null 2>&1
  ); then
    note_ok "Operator credentials loaded & verified (load-env.sh + cc-init.sh)"
  else
    note_warn "Operator credentials could not be loaded from GSM/env. Verify gcloud Secret Manager access for roster '${SCL_ORG:-default}' (project '${GCP_PROJECT_ARG:-check roster profile}')."
  fi
fi

# 4. Check git access to super-docs repo (if configured)
if [ "${ISSUES}" -eq 0 ]; then
  DOCS_REPO="$(
    cd "${REPO_ROOT}"
    # shellcheck disable=SC1091
    source ./scripts/load-env.sh >/dev/null 2>&1 || true
    printf '%s' "${SCL_SUPER_DOCS_REPO:-${SCL_CHAUF_DOCS_REPO:-${SCL_ORCA_DOCS_REPO:-}}}"
  )"
  if [ -n "${DOCS_REPO}" ]; then
    case "${DOCS_REPO}" in
      http://*|https://*|ssh://*|git@*|/*) DOCS_URL="${DOCS_REPO}" ;;
      *) DOCS_URL="https://github.com/${DOCS_REPO%.git}.git" ;;
    esac
    if GIT_TERMINAL_PROMPT=0 git ls-remote "${DOCS_URL}" HEAD >/dev/null 2>&1; then
      note_ok "Git access verified for super-docs (${DOCS_REPO})"
    else
      note_warn "Cannot access super-docs repo (${DOCS_REPO}) via git. Authenticate GitHub CLI (gh auth login) or configure git credentials."
    fi
  fi
fi

if [ "${ISSUES}" -gt 0 ]; then
  echo "=== Preflight incomplete (${ISSUES} item(s) need attention) ===" >&2
  exit 1
fi

echo "=== Preflight PASSED — ready to lead${SLUG_ARG:+ '${SLUG_ARG}'} ==="
if [ -n "${SLUG_ARG}" ]; then
  echo "Next: ./scripts/super-docs.sh hydrate ${SLUG_ARG}"
fi
