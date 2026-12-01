#!/usr/bin/env bash
# Interactive setup wizard for onboarding an organization onto Google Cloud Secret Manager.
# Run directly in your local terminal (never inside an AI chat session).
# Secret values are read with echo disabled and piped straight to Secret Manager —
# nothing is printed or written to disk.
#
# Usage:
#   ./scripts/org-setup-gsm.sh [org-name] [gcp-project-id]
#   ./scripts/org-setup-gsm.sh --org <org-name> --set-admin-key <KEY_NAME>
set -euo pipefail

export PATH="/workspace/.onboarding/bin:${HOME}/.local/bin:${PATH}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [ ! -t 0 ]; then
  echo "ERROR: Run this script directly in an interactive terminal (not piped or inside chat)." >&2
  exit 1
fi

if ! command -v gcloud >/dev/null 2>&1; then
  echo "ERROR: 'gcloud' CLI is not on PATH. Install Google Cloud CLI first." >&2
  exit 1
fi

restore_tty() {
  stty echo 2>/dev/null || true
}
trap restore_tty EXIT INT TERM

validate_org_name() {
  local name="$1"
  case "${name}" in
    ''|-*|*[!a-z0-9-]*)
      echo "ERROR: Org name must use lowercase letters, numbers, and hyphens only (got: '${name}')" >&2
      exit 2
      ;;
  esac
}

trim_ws() {
  local s="$1"
  s="${s%$'\r'}"
  s="${s#"${s%%[![:space:]]*}"}"
  s="${s%"${s##*[![:space:]]}"}"
  printf '%s' "${s}"
}

prompt_plain() {
  local label="$1"
  local default_val="${2:-}"
  local reply=""
  if [ -n "${default_val}" ]; then
    printf "%s [%s]: " "${label}" "${default_val}" >&2
  else
    printf "%s: " "${label}" >&2
  fi
  IFS= read -r reply
  reply="$(trim_ws "${reply}")"
  if [ -z "${reply}" ]; then
    reply="${default_val}"
  fi
  printf '%s' "${reply}"
}

prompt_secret() {
  local label="$1"
  local allow_empty="${2:-0}"
  local reply=""
  while true; do
    printf "%s (hidden): " "${label}" >&2
    stty -echo
    IFS= read -r reply
    stty echo 2>/dev/null || true
    printf "\n" >&2
    reply="$(trim_ws "${reply}")"
    if [ -n "${reply}" ] || [ "${allow_empty}" = "1" ]; then
      printf '%s' "${reply}"
      return 0
    fi
    echo "  Value cannot be empty. Please try again." >&2
  done
}

upsert_secret() {
  local project="$1"
  local cfg="$2"
  local name="$3"
  local payload="$4"

  if gcloud secrets describe "${name}" --project="${project}" --configuration="${cfg}" >/dev/null 2>&1; then
    printf '%s\n' "${payload}" | gcloud secrets versions add "${name}" \
      --project="${project}" \
      --configuration="${cfg}" \
      --data-file=- >/dev/null
    echo "[OK] Added new version to Secret Manager secret '${name}' in project '${project}'."
  else
    printf '%s\n' "${payload}" | gcloud secrets create "${name}" \
      --project="${project}" \
      --configuration="${cfg}" \
      --replication-policy="automatic" \
      --data-file=- >/dev/null
    echo "[OK] Created Secret Manager secret '${name}' in project '${project}'."
  fi
}

echo "========================================================================"
echo " CC Orchestrator — Organization Google Secret Manager Setup Wizard"
echo "========================================================================"

ORG=""
GCP_PROJECT=""
SET_ADMIN_KEY=""

while [ $# -gt 0 ]; do
  case "$1" in
    --org|--fleet)
      ORG="${2:?Missing value for $1}"
      shift 2
      ;;
    --gcp-project)
      GCP_PROJECT="${2:?Missing value for --gcp-project}"
      shift 2
      ;;
    --set-admin-key)
      SET_ADMIN_KEY="${2:?Missing value for --set-admin-key}"
      shift 2
      ;;
    -h|--help)
      echo "Usage:"
      echo "  ./scripts/org-setup-gsm.sh [org-name] [gcp-project-id]"
      echo "  ./scripts/org-setup-gsm.sh --org <org-name> --set-admin-key <KEY_NAME>"
      exit 0
      ;;
    *)
      if [ -z "${ORG}" ]; then
        ORG="$1"
      elif [ -z "${GCP_PROJECT}" ]; then
        GCP_PROJECT="$1"
      else
        echo "ERROR: Unexpected argument: $1" >&2
        exit 2
      fi
      shift
      ;;
  esac
done

if [ -z "${ORG}" ]; then
  ORG="$(prompt_plain "Organization short name (lowercase, e.g. 2ndcortex or acme)")"
fi
validate_org_name "${ORG}"
# gcloud configuration names must start with a lowercase letter [a-z]
GCLOUD_CFG="cce-${ORG}"

if [ -n "${SET_ADMIN_KEY}" ]; then
  case "${SET_ADMIN_KEY}" in
    ''|[0-9]*|*[!A-Z0-9_]*)
      echo "ERROR: Key name must be uppercase letters, numbers, and underscores (got: '${SET_ADMIN_KEY}')" >&2
      exit 2
      ;;
  esac
  if [ -z "${GCP_PROJECT}" ]; then
    GCP_PROJECT="$(gcloud config get-value project --configuration="${GCLOUD_CFG}" 2>/dev/null | tr -d '\r\n ' || true)"
    [ "${GCP_PROJECT}" = "(unset)" ] && GCP_PROJECT=""
  fi
  if [ -z "${GCP_PROJECT}" ]; then
    echo "ERROR: Could not resolve GCP project for gcloud config '${GCLOUD_CFG}'. Pass --gcp-project <id>." >&2
    exit 1
  fi
  echo "Updating single key '${SET_ADMIN_KEY}' in 'cce-orchestrator-admin' (org: ${ORG}, project: ${GCP_PROJECT})..."
  NEW_VAL="$(prompt_secret "${SET_ADMIN_KEY}")"
  EXISTING_ADMIN="$(gcloud secrets versions access latest --secret="cce-orchestrator-admin" --project="${GCP_PROJECT}" --configuration="${GCLOUD_CFG}" 2>/dev/null || true)"
  MERGED_ADMIN="$(EXISTING_ADMIN="${EXISTING_ADMIN}" KEY_NAME="${SET_ADMIN_KEY}" NEW_VAL="${NEW_VAL}" node - << 'NODE_EOF'
const existing = String(process.env.EXISTING_ADMIN || '').replace(/\r\n?/g, '\n');
const key = String(process.env.KEY_NAME || '');
const val = String(process.env.NEW_VAL || '');
const lines = existing ? existing.split('\n').filter((l) => l.trim() !== '') : [];
let replaced = false;
const next = lines.map((line) => {
  if (line.startsWith(key + '=')) {
    replaced = true;
    return `${key}=${val}`;
  }
  return line;
});
if (!replaced) next.push(`${key}=${val}`);
process.stdout.write(next.join('\n'));
NODE_EOF
  )"
  upsert_secret "${GCP_PROJECT}" "${GCLOUD_CFG}" "cce-orchestrator-admin" "${MERGED_ADMIN}"
  unset NEW_VAL EXISTING_ADMIN MERGED_ADMIN
  echo "Done! Re-run './scripts/deploy-fleet-dashboard.sh --org ${ORG}' if this secret should be synced to CC Dispatch."
  exit 0
fi

echo ""
echo "--- Step 1: Isolated gcloud configuration ('${GCLOUD_CFG}') & Google Sign-In ---"
if gcloud config configurations describe "${GCLOUD_CFG}" >/dev/null 2>&1; then
  echo "[OK] Reusing existing gcloud configuration '${GCLOUD_CFG}'."
else
  gcloud config configurations create "${GCLOUD_CFG}" --no-activate >/dev/null
  echo "[OK] Created gcloud configuration '${GCLOUD_CFG}'."
fi

ACTIVE_ACCT="$(gcloud auth list --configuration="${GCLOUD_CFG}" --filter=status:ACTIVE --format='value(account)' 2>/dev/null | head -n 1 || true)"
if [ -n "${ACTIVE_ACCT}" ]; then
  USE_EXISTING="$(prompt_plain "Signed in as ${ACTIVE_ACCT}. Keep this Google account? (Y/n)" "Y")"
  case "${USE_EXISTING}" in
    n|N|no|NO)
      gcloud auth login --configuration="${GCLOUD_CFG}"
      ;;
  esac
else
  echo "Opening browser for Google Cloud login (configuration: '${GCLOUD_CFG}')..."
  gcloud auth login --configuration="${GCLOUD_CFG}"
fi

echo ""
echo "--- Step 2: Select GCP Project & Enable Secret Manager API ---"
CURRENT_PROJ="$(gcloud config get-value project --configuration="${GCLOUD_CFG}" 2>/dev/null | tr -d '\r\n ' || true)"
[ "${CURRENT_PROJ}" = "(unset)" ] && CURRENT_PROJ=""

if [ -z "${GCP_PROJECT}" ]; then
  echo "Available GCP projects for this account:"
  gcloud projects list --configuration="${GCLOUD_CFG}" --format='table(projectId,name)' || true
  echo ""
  GCP_PROJECT="$(prompt_plain "Enter GCP Project ID for org '${ORG}'" "${CURRENT_PROJ}")"
fi

if [ -z "${GCP_PROJECT}" ]; then
  echo "ERROR: GCP Project ID is required." >&2
  exit 1
fi

gcloud config set project "${GCP_PROJECT}" --configuration="${GCLOUD_CFG}" >/dev/null
echo "Enabling Secret Manager API on '${GCP_PROJECT}'..."
gcloud services enable secretmanager.googleapis.com --project="${GCP_PROJECT}" --configuration="${GCLOUD_CFG}"
echo "[OK] Secret Manager API enabled on '${GCP_PROJECT}'."

echo ""
echo "--- Step 3: Shared Operator Secret (cce-orchestrator-shared) ---"
DO_SHARED="$(prompt_plain "Create/update 'cce-orchestrator-shared'? (Y/n)" "Y")"
case "${DO_SHARED}" in
  n|N|no|NO)
    echo "[SKIP] Skipping cce-orchestrator-shared."
    ;;
  *)
    CF_DOMAIN="$(prompt_plain "SCL_CF_DOMAIN (bare Cloudflare domain, e.g. mytunnels.fyi)")"
    CF_DOMAIN="$(printf '%s' "${CF_DOMAIN}" | tr -d '\r\n ' | sed -E 's#^https?://##; s#^\*\.##; s#/*$##')"
    CF_ACCESS_ID="$(prompt_plain "SCL_CF_ACCESS_CLIENT_ID (Service Token Client ID, ends in .access)")"
    CF_ACCESS_SECRET="$(prompt_secret "SCL_CF_ACCESS_CLIENT_SECRET (Service Token Secret, prefixed cfast_)")"
    CHAUF_DOCS_REPO="$(prompt_plain "SCL_CHAUF_DOCS_REPO (org Chauffeur docs repo, e.g. ${ORG}/chauf-docs — Enter to skip)" "${ORG}/chauf-docs")"
    CHAUF_DOCS_REPO="$(printf '%s' "${CHAUF_DOCS_REPO}" | tr -d '\r\n ' | sed -E 's#^https?://github\.com/##; s#\.git$##; s#/*$##')"

    SHARED_PAYLOAD="$(printf 'SCL_CF_DOMAIN=%s\nSCL_CF_ACCESS_CLIENT_ID=%s\nSCL_CF_ACCESS_CLIENT_SECRET=%s' \
      "${CF_DOMAIN}" "${CF_ACCESS_ID}" "${CF_ACCESS_SECRET}")"
    if [ -n "${CHAUF_DOCS_REPO}" ]; then
      SHARED_PAYLOAD="$(printf '%s\nSCL_CHAUF_DOCS_REPO=%s' "${SHARED_PAYLOAD}" "${CHAUF_DOCS_REPO}")"
    fi
    upsert_secret "${GCP_PROJECT}" "${GCLOUD_CFG}" "cce-orchestrator-shared" "${SHARED_PAYLOAD}"
    unset CF_DOMAIN CF_ACCESS_ID CF_ACCESS_SECRET CHAUF_DOCS_REPO SHARED_PAYLOAD
    ;;
esac

echo ""
echo "--- Step 4: Admin Bootstrap Secret (cce-orchestrator-admin) ---"
DO_ADMIN="$(prompt_plain "Create/update 'cce-orchestrator-admin'? (Y/n)" "Y")"
VERIFY_MODE="operate"
case "${DO_ADMIN}" in
  n|N|no|NO)
    echo "[SKIP] Skipping cce-orchestrator-admin."
    ;;
  *)
    VERIFY_MODE="bootstrap"
    RAILWAY_TOK="$(prompt_secret "SCL_RAILWAY_API_TOKEN (Account/Workspace token)")"
    CF_API_TOK="$(prompt_secret "SCL_CF_API_TOKEN (Tunnel + DNS scoped API token)")"
    CF_ACCT_ID="$(prompt_plain "SCL_CF_ACCOUNT_ID (32-char Cloudflare Account ID)")"
    CF_ZONE_ID="$(prompt_plain "SCL_CF_ZONE_ID (32-char Cloudflare Zone ID)")"
    echo "  (Press Enter on SCL_MCP_BASE_SECRET to auto-generate a new 64-char hex secret)"
    MCP_BASE="$(prompt_secret "SCL_MCP_BASE_SECRET" "1")"
    if [ -z "${MCP_BASE}" ]; then
      MCP_BASE="$(openssl rand -hex 32)"
      echo "  [OK] Auto-generated fresh 64-char hex SCL_MCP_BASE_SECRET."
    fi
    echo "  (Optional — press Enter to skip! Default is persistent interactive 'claude auth login' per worker, which enables Remote Control.)"
    CLAUDE_TOK="$(prompt_secret "SCL_CLAUDE_CODE_OAUTH_TOKEN (optional headless fallback from 'claude setup-token')" "1")"
    ANTHROPIC_KEY="$(prompt_secret "SCL_ANTHROPIC_API_KEY (optional direct Anthropic API key for pay-as-you-go workers)" "1")"
    OPENROUTER_KEY="$(prompt_secret "SCL_OPENROUTER_API_KEY (optional OpenRouter key for pay-as-you-go / multi-model workers)" "1")"
    echo "  (Optional — Fine-Grained GitHub PAT scoped ONLY to chauf-docs with 'Contents: Read-only' so CC Dispatch lists all worker .md files & enables hover previews)"
    CHAUF_DOCS_RO_TOK="$(prompt_secret "SCL_CHAUF_DOCS_RO_TOKEN (optional read-only GitHub PAT for chauf-docs)" "1")"

    ADMIN_PAYLOAD="$(printf 'SCL_RAILWAY_API_TOKEN=%s\nSCL_CF_API_TOKEN=%s\nSCL_CF_ACCOUNT_ID=%s\nSCL_CF_ZONE_ID=%s\nSCL_MCP_BASE_SECRET=%s' \
      "${RAILWAY_TOK}" "${CF_API_TOK}" "${CF_ACCT_ID}" "${CF_ZONE_ID}" "${MCP_BASE}")"
    if [ -n "${CLAUDE_TOK}" ]; then
      ADMIN_PAYLOAD="$(printf '%s\nSCL_CLAUDE_CODE_OAUTH_TOKEN=%s' "${ADMIN_PAYLOAD}" "${CLAUDE_TOK}")"
    fi
    if [ -n "${ANTHROPIC_KEY}" ]; then
      ADMIN_PAYLOAD="$(printf '%s\nSCL_ANTHROPIC_API_KEY=%s' "${ADMIN_PAYLOAD}" "${ANTHROPIC_KEY}")"
    fi
    if [ -n "${OPENROUTER_KEY}" ]; then
      ADMIN_PAYLOAD="$(printf '%s\nSCL_OPENROUTER_API_KEY=%s' "${ADMIN_PAYLOAD}" "${OPENROUTER_KEY}")"
    fi
    if [ -n "${CHAUF_DOCS_RO_TOK}" ]; then
      ADMIN_PAYLOAD="$(printf '%s\nSCL_CHAUF_DOCS_RO_TOKEN=%s' "${ADMIN_PAYLOAD}" "${CHAUF_DOCS_RO_TOK}")"
    fi
    upsert_secret "${GCP_PROJECT}" "${GCLOUD_CFG}" "cce-orchestrator-admin" "${ADMIN_PAYLOAD}"
    unset RAILWAY_TOK CF_API_TOK CF_ACCT_ID CF_ZONE_ID MCP_BASE CLAUDE_TOK ANTHROPIC_KEY OPENROUTER_KEY CHAUF_DOCS_RO_TOK ADMIN_PAYLOAD
    ;;
esac

echo ""
echo "--- Step 5: Save Non-Secret Org Profile & Verify ---"
"${SCRIPT_DIR}/org-profile.sh" init "${ORG}" \
  --gcp-project "${GCP_PROJECT}" \
  --gcloud-config "${GCLOUD_CFG}"

echo ""
echo "Running pre-flight check (mode: ${VERIFY_MODE})..."
"${SCRIPT_DIR}/cc-init.sh" --org "${ORG}" --mode "${VERIFY_MODE}" --skip-validate

echo ""
echo "========================================================================"
echo " Done! Org '${ORG}' is configured and verified."
echo " Use in any session with: export SCL_ORG=${ORG}   (or --org ${ORG})"
echo "========================================================================"
