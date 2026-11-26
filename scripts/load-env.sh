#!/usr/bin/env bash
# Shared multi-organization environment loader for labs-cc-dispatch.
# Supports (in precedence order):
#   1. Existing shell environment variables (Codex Cloud, CI, manual exports)
#   2. Optional org profile (${SCL_ORGS_DIR:-~/.config/cc-dispatch/orgs}/<SCL_ORG>.env)
#      selecting provider, GCP project, gcloud named config, and secret names
#   3. Secret provider (SCL_SECRET_PROVIDER=auto|gcp-sm|gcp-sm-rest|dotenv|shell):
#      - gcp-sm-rest: Google Cloud Secret Manager via scripts/gsm-fetch.mjs (no gcloud needed)
#      - gcp-sm:      Google Cloud Secret Manager via gcloud CLI (honors CLOUDSDK_ACTIVE_CONFIG_NAME)
#      - dotenv:      Local private dotenv file (SCL_ENV_FILE or ~/.config/cc-dispatch/.env)
#      - shell:       Shell environment variables only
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
    # Existing shell env always wins (portable across bash and zsh)
    local existing=""
    eval "existing=\"\${${key}:-}\""
    if [ -z "${existing}" ]; then
      export "${key}=${val}"
    fi
  done
}

_scl_load_env_main() {
  local load_dir script_path=""
  if [ -n "${BASH_SOURCE[0]:-}" ]; then
    script_path="${BASH_SOURCE[0]}"
  elif [ -n "${ZSH_VERSION:-}" ]; then
    eval 'script_path="${(%):-%x}"'
  else
    script_path="$0"
  fi
  load_dir="$(cd "$(dirname "${script_path}")" && pwd)"

  local orgs_dir="${SCL_ORGS_DIR:-}"
  if [ -z "${orgs_dir}" ]; then
    if [ -d "${HOME}/.config/cc-dispatch/orgs" ]; then
      orgs_dir="${HOME}/.config/cc-dispatch/orgs"
    elif [ -d "${HOME}/.config/cc-orchestrator/orgs" ]; then
      orgs_dir="${HOME}/.config/cc-orchestrator/orgs"
    elif [ -d "${HOME}/.config/cce-orchestrator/orgs" ]; then
      orgs_dir="${HOME}/.config/cce-orchestrator/orgs"
    else
      orgs_dir="${HOME}/.config/cc-dispatch/orgs"
    fi
  fi
  local org_profile=""

  # 1. Resolve org profile (explicit SCL_ORG, or auto-select if exactly 1 profile exists
  #    and no direct provider/secret env vars were already supplied)
  if [ -n "${SCL_ORG:-}" ]; then
    org_profile="${orgs_dir}/${SCL_ORG}.env"
    if [ -f "${org_profile}" ]; then
      _scl_parse_dotenv_stream < "${org_profile}"
    else
      echo "[load-env] WARN: Org profile not found for SCL_ORG='${SCL_ORG}' (${org_profile})." >&2
    fi
  elif [ -z "${SCL_GCP_PROJECT:-}" ] \
    && [ -z "${SCL_GCP_SA_KEY_JSON:-}" ] \
    && [ -z "${SCL_GCP_SA_KEY_B64:-}" ] \
    && [ -z "${GOOGLE_APPLICATION_CREDENTIALS:-}" ] \
    && [ -z "${SCL_ENV_FILE:-}" ] \
    && [ -z "${SCL_CF_DOMAIN:-}" ] \
    && [ -d "${orgs_dir}" ]; then
    local match_count=0
    local single_profile=""
    local f
    for f in "${orgs_dir}"/*.env; do
      [ -f "${f}" ] || continue
      match_count=$((match_count + 1))
      single_profile="${f}"
    done
    if [ "${match_count}" -eq 1 ]; then
      export SCL_ORG="$(basename "${single_profile}" .env)"
      _scl_parse_dotenv_stream < "${single_profile}"
    fi
  fi

  local provider="${SCL_SECRET_PROVIDER:-auto}"
  local gcp_project="${SCL_GCP_PROJECT:-}"
  local loaded_gsm=0
  local has_sa_cred=0
  local raw_source=""
  local secret_name payload

  if [ -n "${SCL_GCP_SA_KEY_JSON:-}" ] || [ -n "${SCL_GCP_SA_KEY_B64:-}" ] || [ -n "${GOOGLE_APPLICATION_CREDENTIALS:-}" ]; then
    case "${SCL_GCP_SA_KEY_JSON:-}${SCL_GCP_SA_KEY_B64:-}" in
      CODEX_NET_SECRET*) ;;
      *) has_sa_cred=1 ;;
    esac
  fi

  case "${provider}" in
    auto|gcp-sm|gcp-sm-rest|dotenv|shell) ;;
    *)
      echo "[load-env] WARN: Unsupported SCL_SECRET_PROVIDER='${provider}'. Supported: auto, gcp-sm, gcp-sm-rest, dotenv, shell." >&2
      provider="shell"
      ;;
  esac

  # 2. Direct Secret Manager REST API via Node.js (Codex Cloud / containers without gcloud)
  if { [ "${provider}" = "auto" ] || [ "${provider}" = "gcp-sm-rest" ]; } && [ "${has_sa_cred}" -eq 1 ]; then
    if command -v node >/dev/null 2>&1 && [ -f "${load_dir}/gsm-fetch.mjs" ]; then
      if payload="$(node "${load_dir}/gsm-fetch.mjs" "${gcp_project:--}" \
        "${SCL_GSM_SHARED_SECRET:-cce-orchestrator-shared}" \
        "${SCL_GSM_ADMIN_SECRET:-cce-orchestrator-admin}" \
        "${SCL_GSM_OPERATOR_SECRET:-cce-orchestrator-operator}" 2>/dev/null)"; then
        _scl_parse_dotenv_stream <<< "${payload}"
        loaded_gsm=1
        raw_source="gcp-secret-manager-rest:${gcp_project:-sa-default}"
      else
        echo "[load-env] WARN: Direct Secret Manager fetch via gsm-fetch.mjs failed (check SA permissions/allowlist)." >&2
      fi
    fi
  fi

  # 3. gcloud CLI (interactive Antigravity / Gemini CLI / Cloud Workstations)
  if [ "${loaded_gsm}" -eq 0 ] && { [ "${provider}" = "auto" ] || [ "${provider}" = "gcp-sm" ]; }; then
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
          raw_source="gcp-secret-manager:${gcp_project}"
        fi
      fi
    fi
  fi

  # 4. Optional local private dotenv file
  if [ "${loaded_gsm}" -eq 0 ] && { [ "${provider}" = "auto" ] || [ "${provider}" = "dotenv" ]; }; then
    local env_file="${SCL_ENV_FILE:-}"
    if [ -z "${env_file}" ] && [ -f "${HOME}/.config/cc-dispatch/.env" ]; then
      env_file="${HOME}/.config/cc-dispatch/.env"
    elif [ -z "${env_file}" ] && [ -f "${HOME}/.config/cc-orchestrator/.env" ]; then
      env_file="${HOME}/.config/cc-orchestrator/.env"
    elif [ -z "${env_file}" ] && [ -f "${HOME}/.config/cce-orchestrator/.env" ]; then
      env_file="${HOME}/.config/cce-orchestrator/.env"
    fi

    if [ -n "${env_file}" ] && [ -f "${env_file}" ]; then
      _scl_parse_dotenv_stream < "${env_file}"
      raw_source="dotenv:${env_file}"
    fi
  fi

  if [ -z "${raw_source}" ]; then
    raw_source="shell-env"
  fi

  if [ -n "${SCL_ORG:-}" ]; then
    export SCL_ENV_SOURCE="org:${SCL_ORG}/${raw_source}"
  else
    export SCL_ENV_SOURCE="${raw_source}"
  fi
}

_scl_load_env_main

if [ "${_scl_load_is_sourced}" -eq 0 ]; then
  if [ "${1:-}" = "--print-source" ]; then
    printf '%s\n' "${SCL_ENV_SOURCE}"
  fi
fi
