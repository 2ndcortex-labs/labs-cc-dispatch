#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
ONBOARDING_BIN="/workspace/.onboarding/bin"
LOCAL_BIN="${HOME}/.local/bin"

MODE="setup"
STRICT=0
SKIP_CLI=0
SKIP_VALIDATE=0

while [ $# -gt 0 ]; do
  case "$1" in
    --org)
      export SCL_ORG="${2:?Missing value for --org}"
      shift 2
      ;;
    --mode)
      MODE="${2:?Missing value for --mode}"
      shift 2
      ;;
    --strict)
      STRICT=1
      shift
      ;;
    --skip-cli)
      SKIP_CLI=1
      shift
      ;;
    --skip-validate)
      SKIP_VALIDATE=1
      shift
      ;;
    setup|check|operate|bootstrap)
      MODE="$1"
      shift
      ;;
    *)
      echo "Usage: $0 [--org <org>] [--mode setup|check|operate|bootstrap] [--strict] [--skip-cli] [--skip-validate]" >&2
      exit 2
      ;;
  esac
done

# Load SCL_* variables from org profile + Secret Manager (or shell env / optional local .env)
# shellcheck disable=SC1091
source "${SCRIPT_DIR}/load-env.sh"

# Bridge SCL_RAILWAY_API_TOKEN to RAILWAY_API_TOKEN for native Railway CLI
if [ -n "${SCL_RAILWAY_API_TOKEN:-}" ]; then
  export RAILWAY_API_TOKEN="${SCL_RAILWAY_API_TOKEN}"
fi

export PATH="${ONBOARDING_BIN}:${LOCAL_BIN}:${PATH}"

echo "========================================================================"
echo " CCE Orchestrator Automated Setup & Pre-Flight (Mode: ${MODE})"
echo "========================================================================"

# 1. Persist PATH in shell rc files (Idempotent across restarts)
PATH_LINE='export PATH="/workspace/.onboarding/bin:${HOME}/.local/bin:${PATH}"'
RC_FILES=("${HOME}/.bashrc" "${HOME}/.profile")
if [ "$(uname -s)" = "Darwin" ] || [ -f "${HOME}/.zshrc" ]; then
  RC_FILES+=("${HOME}/.zshrc")
fi
for rc_file in "${RC_FILES[@]}"; do
  if [ -f "${rc_file}" ]; then
    if ! grep -Fq "/workspace/.onboarding/bin" "${rc_file}" 2>/dev/null; then
      printf "\n# Added by cce-init.sh\n%s\n" "${PATH_LINE}" >> "${rc_file}"
    fi
  else
    printf "# Added by cce-init.sh\n%s\n" "${PATH_LINE}" > "${rc_file}"
  fi
done

# 2. Verify Node.js runtime (>=22 required; Node 24 is natively supported)
if command -v node >/dev/null 2>&1; then
  NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
  if [ "${NODE_MAJOR}" -ge 22 ]; then
    echo "[OK] Node.js Runtime: $(node -v) (>=22 supported; using native host runtime)"
  else
    echo "[ERROR] Node.js Runtime: $(node -v) found, but >=22 is required" >&2
    exit 1
  fi
else
  echo "[ERROR] Node.js Runtime: node not found on PATH" >&2
  exit 1
fi

# 3. Automated Railway CLI installation outside git checkout (Idempotent)
if [ "${SKIP_CLI}" -eq 0 ]; then
  if command -v railway >/dev/null 2>&1; then
    echo "[OK] Railway CLI: $(railway --version) ($(command -v railway))"
  else
    echo "[SETUP] Installing pinned Railway CLI outside git checkout..."
    if bash "${SCRIPT_DIR}/install-railway-cli.sh"; then
      echo "[OK] Railway CLI: $(railway --version) ($(command -v railway))"
    else
      echo "[WARN] Railway CLI download failed (check network/proxy allowlist)" >&2
      if [ "${MODE}" = "bootstrap" ] || [ "${STRICT}" -eq 1 ]; then
        exit 1
      fi
    fi
  fi
fi

# 4. Automated Repository & Gateway Smoke Validation during setup
if [ "${SKIP_VALIDATE}" -eq 0 ] && { [ "${MODE}" = "setup" ] || [ "${MODE}" = "check" ]; }; then
  echo "------------------------------------------------------------------------"
  echo "[VALIDATE] Running repository & gateway validation suite..."
  (cd "${REPO_ROOT}" && bash "${SCRIPT_DIR}/validate.sh")
fi

echo "------------------------------------------------------------------------"

# 5. Read-Only Environment & Secret Source Inspection
echo "[INFO] Organization:  ${SCL_ORG:-<none>}"
echo "[INFO] Secret Source: ${SCL_ENV_SOURCE:-shell-env}"
if [ -z "${SCL_ORG:-}" ] && [ -x "${SCRIPT_DIR}/org-profile.sh" ]; then
  AVAILABLE_ORGS="$("${SCRIPT_DIR}/org-profile.sh" list || true)"
  if [ -n "${AVAILABLE_ORGS}" ]; then
    echo "[INFO] Configured org profiles (select with --org <name> or export SCL_ORG=<name>):"
    printf '  - %s\n' ${AVAILABLE_ORGS}
  fi
fi
if [[ "${SCL_GCP_SA_KEY_JSON:-}" == CODEX_NET_SECRET* ]] || [[ "${SCL_GCP_SA_KEY_B64:-}" == CODEX_NET_SECRET* ]]; then
  echo "[WARN] SCL_GCP_SA_KEY_JSON / SCL_GCP_SA_KEY_B64 is set as a 'Network secret' placeholder; move it to 'Environment variable' in Codex Personal Vault." >&2
fi
missing_shared=()
missing_admin=()

check_var() {
  local var_name="$1"
  local group="$2"
  local desc="$3"
  local val="${!var_name:-}"

  if [ -z "${val}" ]; then
    if [ "${group}" = "shared" ]; then
      missing_shared+=("  - ${var_name}: ${desc}")
    else
      missing_admin+=("  - ${var_name}: ${desc}")
    fi
  elif [[ "${val}" == CODEX_NET_SECRET* ]] && [[ "${var_name}" =~ ^(SCL_RAILWAY_API_TOKEN|SCL_CF_API_TOKEN|SCL_MCP_BASE_SECRET|SCL_CLAUDE_CODE_OAUTH_TOKEN)$ ]]; then
    missing_admin+=("  - ${var_name}: Set as 'Network secret' placeholder; move to 'Environment variable' in Personal Vault")
  fi
}

check_var "SCL_CF_DOMAIN"               "shared" "GSM 'cce-orchestrator-shared' or Codex Shared Env (e.g. mytunnels.fyi)"
check_var "SCL_CF_ACCESS_CLIENT_ID"     "shared" "GSM 'cce-orchestrator-shared' or Codex Shared Env"
check_var "SCL_CF_ACCESS_CLIENT_SECRET" "shared" "GSM 'cce-orchestrator-shared' or Codex Shared Env"

check_var "SCL_MCP_BASE_SECRET"         "admin"  "GSM 'cce-orchestrator-admin' or Codex Personal Vault (openssl rand -hex 32)"
check_var "SCL_CF_ACCOUNT_ID"           "admin"  "GSM 'cce-orchestrator-admin' or Codex Personal Vault"
check_var "SCL_CF_ZONE_ID"              "admin"  "GSM 'cce-orchestrator-admin' or Codex Personal Vault"
check_var "SCL_CF_API_TOKEN"            "admin"  "GSM 'cce-orchestrator-admin' or Codex Personal Vault (Cloudflare API Token)"
check_var "SCL_RAILWAY_API_TOKEN"       "admin"  "GSM 'cce-orchestrator-admin' or Codex Personal Vault (Railway API Token)"

if [[ "${SCL_CLAUDE_CODE_OAUTH_TOKEN:-}" == CODEX_NET_SECRET* ]]; then
  missing_admin+=("  - SCL_CLAUDE_CODE_OAUTH_TOKEN: Set as 'Network secret' placeholder; move to 'Environment variable' or unset to use default persistent interactive login")
fi

if [ -n "${SCL_CLAUDE_CODE_OAUTH_TOKEN:-}" ]; then
  echo "[INFO] Claude Auth Default: Persistent per-worker OAuth (CLAUDE_CONFIG_DIR=/workspace/.config/claude, Remote Control ready). Optional headless SCL_CLAUDE_CODE_OAUTH_TOKEN is also present in vault (not injected by default)."
else
  echo "[INFO] Claude Auth Default: Persistent per-worker OAuth (CLAUDE_CONFIG_DIR=/workspace/.config/claude, Remote Control ready — one-time 'claude auth login' in /terminal)."
fi

if [ ${#missing_shared[@]} -eq 0 ]; then
  echo "[OK] Shared Operator Environment Variables: READY"
else
  echo "[MISSING] Shared Operator Settings (set SCL_GCP_PROJECT for Google Secret Manager, or Codex Shared Env):"
  printf '%s\n' "${missing_shared[@]}"
fi

echo "------------------------------------------------------------------------"

if [ ${#missing_admin[@]} -eq 0 ]; then
  echo "[OK] Admin Bootstrap Secrets: READY"
else
  echo "[MISSING/MISCONFIGURED] Admin Bootstrap Settings (GSM 'cce-orchestrator-admin' or Codex Personal Vault):"
  printf '%s\n' "${missing_admin[@]}"
fi
echo "========================================================================"

# 6. Mode-specific enforcement
if [ "${MODE}" = "setup" ] || [ "${MODE}" = "check" ]; then
  if [ "${STRICT}" -eq 1 ] && { [ ${#missing_shared[@]} -gt 0 ] || [ ${#missing_admin[@]} -gt 0 ]; }; then
    exit 1
  fi
  echo "Setup complete. Worktree is clean ($(git -C "${REPO_ROOT}" status --porcelain | wc -l | tr -d ' ') modified files)."
  exit 0
fi

if [ "${MODE}" = "operate" ]; then
  if [ ${#missing_shared[@]} -gt 0 ]; then
    echo "ERROR: Shared Cloud Environment variables are missing." >&2
    exit 1
  fi
  if [ -z "${SCL_MCP_BEARER_TOKEN:-}" ] && [ -z "${SCL_MCP_BASE_SECRET:-}" ]; then
    echo "ERROR: Operator requires SCL_MCP_BEARER_TOKEN or SCL_MCP_BASE_SECRET." >&2
    exit 1
  fi
  echo "Operator pre-flight passed."
  exit 0
fi

if [ "${MODE}" = "bootstrap" ]; then
  if [ ${#missing_shared[@]} -gt 0 ] || [ ${#missing_admin[@]} -gt 0 ]; then
    echo "ERROR: Cannot bootstrap until all shared and admin variables are set." >&2
    exit 1
  fi

  railway whoami
fi
