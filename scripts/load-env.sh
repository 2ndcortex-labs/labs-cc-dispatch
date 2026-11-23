#!/usr/bin/env bash
# Shared environment loader for labs-cce-railway-orchestrator.
# Supports (in precedence order):
#   1. Existing shell environment variables (Codex Cloud, CI, manual exports)
#   2. Google Cloud Secret Manager (when SCL_GCP_PROJECT is set or SCL_USE_GSM=1)
#   3. Optional local private dotenv file (SCL_ENV_FILE or ~/.config/cce-orchestrator/.env)
#
# Safe to source from any script; produces no stdout output when sourced.

_scl_load_is_sourced=0
(return 0 2>/dev/null) && _scl_load_is_sourced=1

_scl_parse_dotenv_stream() {
  local line key val first_char last_char
  while IFS= read -r line || [ -n "${line}" ]; do
    line="${line%$'\r'}"
    # Trim leading/trailing whitespace
    line="${line#"${line%%[![:space:]]*}"}"
    line="${line%"${line##*[![:space:]]}"}"
    [ -z "${line}" ] && continue
    case "${line}" in
      \#*) continue ;;
      export\ *) line="${line#export }" ;;
    esac
    case "${line}" in
      *=*) ;;
      *) continue ;;
    esac
    key="${line%%=*}"
    val="${line#*=}"
    # Validate shell identifier
    case "${key}" in
      ''|[0-9]*|*[!A-Za-z0-9_]*) continue ;;
    esac
    # Strip matching outer quotes
    if [ "${#val}" -ge 2 ]; then
      first_char="${val%"${val#?}"}"
      last_char="${val#"${val%?}"}"
      if [ "${first_char}" = '"' ] && [ "${last_char}" = '"' ]; then
        val="${val#\"}"
        val="${val%\"}"
      elif [ "${first_char}" = "'" ] && [ "${last_char}" = "'" ]; then
        val="${val#\'}"
        val="${val%\'}"
      fi
    fi
    # Existing shell env always wins
    if [ -z "${!key:-}" ]; then
      export "${key}=${val}"
    fi
  done
}

_scl_load_env_main() {
  local load_dir
  load_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

  local gcp_project="${SCL_GCP_PROJECT:-}"
  local loaded_gsm=0
  local has_sa_cred=0
  local secret_name payload

  if [ -n "${SCL_GCP_SA_KEY_JSON:-}" ] || [ -n "${SCL_GCP_SA_KEY_B64:-}" ] || [ -n "${GOOGLE_APPLICATION_CREDENTIALS:-}" ]; then
    case "${SCL_GCP_SA_KEY_JSON:-}${SCL_GCP_SA_KEY_B64:-}" in
      CODEX_NET_SECRET*) ;;
      *) has_sa_cred=1 ;;
    esac
  fi

  # Path 1: Direct Secret Manager REST API via Node.js (works in Codex Cloud / containers without gcloud)
  if [ "${has_sa_cred}" -eq 1 ]; then
    if command -v node >/dev/null 2>&1 && [ -f "${load_dir}/gsm-fetch.mjs" ]; then
      if payload="$(node "${load_dir}/gsm-fetch.mjs" "${gcp_project:--}" \
        "${SCL_GSM_SHARED_SECRET:-cce-orchestrator-shared}" \
        "${SCL_GSM_ADMIN_SECRET:-cce-orchestrator-admin}" \
        "${SCL_GSM_OPERATOR_SECRET:-cce-orchestrator-operator}" 2>/dev/null)"; then
        _scl_parse_dotenv_stream <<< "${payload}"
        loaded_gsm=1
        export SCL_ENV_SOURCE="gcp-secret-manager-rest:${gcp_project:-sa-default}"
      else
        echo "[load-env] WARN: Direct Secret Manager fetch via gsm-fetch.mjs failed (check SA permissions/allowlist)." >&2
      fi
    fi
  fi

  # Path 2: gcloud CLI (interactive Antigravity / Gemini CLI / Cloud Workstations)
  if [ "${loaded_gsm}" -eq 0 ]; then
    if [ -z "${gcp_project}" ] && [ "${SCL_USE_GSM:-0}" = "1" ] && command -v gcloud >/dev/null 2>&1; then
      gcp_project="$(gcloud config get-value project 2>/dev/null | tr -d '\r\n ' || true)"
      [ "${gcp_project}" = "(unset)" ] && gcp_project=""
    fi

    if [ -n "${gcp_project}" ]; then
      if ! command -v gcloud >/dev/null 2>&1; then
        echo "[load-env] WARN: SCL_GCP_PROJECT=${gcp_project} is set, but 'gcloud' is not on PATH (and no SA key for gsm-fetch.mjs)." >&2
      else
        for secret_name in \
          "${SCL_GSM_SHARED_SECRET:-cce-orchestrator-shared}" \
          "${SCL_GSM_ADMIN_SECRET:-cce-orchestrator-admin}" \
          "${SCL_GSM_OPERATOR_SECRET:-cce-orchestrator-operator}"; do
          [ -n "${secret_name}" ] || continue
          if payload="$(gcloud secrets versions access latest --project="${gcp_project}" --secret="${secret_name}" 2>/dev/null)"; then
            _scl_parse_dotenv_stream <<< "${payload}"
            loaded_gsm=1
          fi
        done
        if [ "${loaded_gsm}" -eq 1 ]; then
          export SCL_ENV_SOURCE="gcp-secret-manager:${gcp_project}"
        fi
      fi
    fi
  fi

  local env_file="${SCL_ENV_FILE:-}"
  if [ -z "${env_file}" ] && [ "${loaded_gsm}" -eq 0 ] && [ -f "${HOME}/.config/cce-orchestrator/.env" ]; then
    env_file="${HOME}/.config/cce-orchestrator/.env"
  fi

  if [ -n "${env_file}" ] && [ -f "${env_file}" ]; then
    _scl_parse_dotenv_stream < "${env_file}"
    if [ -z "${SCL_ENV_SOURCE:-}" ]; then
      export SCL_ENV_SOURCE="dotenv:${env_file}"
    fi
  fi

  if [ -z "${SCL_ENV_SOURCE:-}" ]; then
    export SCL_ENV_SOURCE="shell-env"
  fi
}

_scl_load_env_main

if [ "${_scl_load_is_sourced}" -eq 0 ]; then
  if [ "${1:-}" = "--print-source" ]; then
    printf '%s\n' "${SCL_ENV_SOURCE}"
  fi
fi
