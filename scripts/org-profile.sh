#!/usr/bin/env bash
# Manage non-secret multi-organization routing profiles for labs-cc-dispatch.
# Profiles live at ${SCL_ORGS_DIR:-~/.config/cc-dispatch/orgs}/<org>.env and store
# ONLY routing metadata (provider, GCP project, gcloud named config, secret names) — NEVER tokens.
#
# Usage:
#   scripts/org-profile.sh list
#   scripts/org-profile.sh show <org>
#   scripts/org-profile.sh path <org>
#   scripts/org-profile.sh init <org> --gcp-project <project> [options]
#     --provider <auto|gcp-sm|gcp-sm-rest|dotenv|shell>  (default: gcp-sm)
#     --gcp-project <gcp-project-id>
#     --gcloud-config <gcloud-config-name>               (sets CLOUDSDK_ACTIVE_CONFIG_NAME)
#     --shared-secret <name>                             (default: cce-orchestrator-shared)
#     --admin-secret <name>                              (default: cce-orchestrator-admin)
#     --operator-secret <name>                           (default: cce-orchestrator-operator)
#     --env-file <path>                                  (only for --provider dotenv)
set -euo pipefail

if [ -n "${SCL_ORGS_DIR:-}" ]; then
  ORGS_DIR="${SCL_ORGS_DIR}"
elif [ -d "${HOME}/.config/cc-dispatch/orgs" ]; then
  ORGS_DIR="${HOME}/.config/cc-dispatch/orgs"
elif [ -d "${HOME}/.config/cc-orchestrator/orgs" ]; then
  ORGS_DIR="${HOME}/.config/cc-orchestrator/orgs"
elif [ -d "${HOME}/.config/cce-orchestrator/orgs" ]; then
  ORGS_DIR="${HOME}/.config/cce-orchestrator/orgs"
else
  ORGS_DIR="${HOME}/.config/cc-dispatch/orgs"
fi

usage() {
  echo "Usage: $0 <list|show <org>|path <org>|init <org> [options]>" >&2
  exit 2
}

validate_org_name() {
  local name="$1"
  case "${name}" in
    ''|-*|*[!a-z0-9-]*)
      echo "ERROR: Org name must be lowercase letters, numbers, and hyphens (got: '${name}')" >&2
      exit 2
      ;;
  esac
}

CMD="${1:-}"
[ -n "${CMD}" ] || usage
shift

case "${CMD}" in
  list)
    if [ ! -d "${ORGS_DIR}" ]; then
      exit 0
    fi
    for f in "${ORGS_DIR}"/*.env; do
      [ -f "${f}" ] || continue
      base="$(basename "${f}" .env)"
      printf '%s\n' "${base}"
    done
    ;;
  path)
    ORG="${1:-}"
    [ -n "${ORG}" ] || usage
    validate_org_name "${ORG}"
    printf '%s/%s.env\n' "${ORGS_DIR}" "${ORG}"
    ;;
  show)
    ORG="${1:-}"
    [ -n "${ORG}" ] || usage
    validate_org_name "${ORG}"
    PROFILE="${ORGS_DIR}/${ORG}.env"
    if [ ! -f "${PROFILE}" ]; then
      echo "ERROR: Org profile not found: ${PROFILE}" >&2
      exit 1
    fi
    cat "${PROFILE}"
    ;;
  init)
    ORG="${1:-}"
    [ -n "${ORG}" ] || usage
    validate_org_name "${ORG}"
    shift

    PROVIDER="gcp-sm"
    GCP_PROJECT=""
    GCLOUD_CONFIG=""
    SHARED_SECRET="cce-orchestrator-shared"
    ADMIN_SECRET="cce-orchestrator-admin"
    OPERATOR_SECRET="cce-orchestrator-operator"
    ENV_FILE=""

    while [ $# -gt 0 ]; do
      case "$1" in
        --provider)
          PROVIDER="${2:?Missing value for --provider}"
          shift 2
          ;;
        --gcp-project)
          GCP_PROJECT="${2:?Missing value for --gcp-project}"
          shift 2
          ;;
        --gcloud-config)
          GCLOUD_CONFIG="${2:?Missing value for --gcloud-config}"
          shift 2
          ;;
        --shared-secret)
          SHARED_SECRET="${2:?Missing value for --shared-secret}"
          shift 2
          ;;
        --admin-secret)
          ADMIN_SECRET="${2:?Missing value for --admin-secret}"
          shift 2
          ;;
        --operator-secret)
          OPERATOR_SECRET="${2:?Missing value for --operator-secret}"
          shift 2
          ;;
        --env-file)
          ENV_FILE="${2:?Missing value for --env-file}"
          shift 2
          ;;
        *)
          echo "ERROR: Unknown option: $1" >&2
          usage
          ;;
      esac
    done

    case "${PROVIDER}" in
      auto|gcp-sm|gcp-sm-rest|dotenv|shell) ;;
      *)
        echo "ERROR: Unsupported provider '${PROVIDER}'. Supported: auto, gcp-sm, gcp-sm-rest, dotenv, shell" >&2
        exit 2
        ;;
    esac

    if [ "${PROVIDER}" = "gcp-sm" ] && [ -z "${GCP_PROJECT}" ]; then
      echo "ERROR: --gcp-project is required when --provider is 'gcp-sm'" >&2
      exit 2
    fi

    if [ -n "${GCLOUD_CONFIG}" ]; then
      case "${GCLOUD_CONFIG}" in
        [a-z]*) ;;
        *)
          echo "ERROR: --gcloud-config must start with a lowercase letter a-z (e.g. cce-${ORG}; got: '${GCLOUD_CONFIG}')" >&2
          exit 2
          ;;
      esac
    fi

    mkdir -p "${ORGS_DIR}"
    chmod 700 "${ORGS_DIR}"
    PROFILE="${ORGS_DIR}/${ORG}.env"

    {
      echo "# Non-secret org profile for '${ORG}' (managed by scripts/org-profile.sh)"
      echo "SCL_SECRET_PROVIDER=${PROVIDER}"
      [ -n "${GCP_PROJECT}" ] && echo "SCL_GCP_PROJECT=${GCP_PROJECT}"
      [ -n "${GCLOUD_CONFIG}" ] && echo "CLOUDSDK_ACTIVE_CONFIG_NAME=${GCLOUD_CONFIG}"
      if [ "${PROVIDER}" = "gcp-sm" ] || [ "${PROVIDER}" = "gcp-sm-rest" ] || [ "${PROVIDER}" = "auto" ]; then
        echo "SCL_GSM_SHARED_SECRET=${SHARED_SECRET}"
        echo "SCL_GSM_ADMIN_SECRET=${ADMIN_SECRET}"
        echo "SCL_GSM_OPERATOR_SECRET=${OPERATOR_SECRET}"
      fi
      [ -n "${ENV_FILE}" ] && echo "SCL_ENV_FILE=${ENV_FILE}"
    } > "${PROFILE}"
    chmod 600 "${PROFILE}"

    echo "Saved org profile: ${PROFILE}"
    if [ -n "${GCLOUD_CONFIG}" ]; then
      echo "Tip: Create/authenticate its isolated gcloud config with:"
      echo "  gcloud config configurations create ${GCLOUD_CONFIG} --no-activate && gcloud auth login --configuration=${GCLOUD_CONFIG} && gcloud config set project ${GCP_PROJECT:-<gcp-project>} --configuration=${GCLOUD_CONFIG}"
    fi
    ;;
  *)
    usage
    ;;
esac
