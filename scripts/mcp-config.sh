#!/usr/bin/env bash
# Generates (or merges) zero-secret Antigravity / Gemini CLI mcp_config.json entries
# for a Railway worker's /tmux and /files MCP endpoints via scripts/mcp-bridge.sh.
#
# Usage:
#   scripts/mcp-config.sh [--org <org>] <project-slug>
#   scripts/mcp-config.sh [--org <org>] <project-slug> --write [~/.gemini/config/mcp_config.json]
set -euo pipefail

if [ "${1:-}" = "--org" ]; then
  export SCL_ORG="${2:?Missing value for --org}"
  shift 2
fi

PROJECT_SLUG="${1:?Usage: mcp-config.sh [--org <org>] <project-slug> [--write [config-path]]}"
shift

WRITE_MODE=0
TARGET_PATH="${HOME}/.gemini/config/mcp_config.json"

while [ $# -gt 0 ]; do
  case "$1" in
    --org)
      export SCL_ORG="${2:?Missing value for --org}"
      shift 2
      ;;
    --write)
      WRITE_MODE=1
      if [ $# -ge 2 ] && [ "${2#--}" = "$2" ]; then
        TARGET_PATH="$2"
        shift 2
      else
        shift
      fi
      ;;
    *)
      echo "Usage: mcp-config.sh [--org <org>] <project-slug> [--write [config-path]]" >&2
      exit 2
      ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BRIDGE_PATH="${SCRIPT_DIR}/mcp-bridge.sh"

python3 - "${PROJECT_SLUG}" "${BRIDGE_PATH}" "${WRITE_MODE}" "${TARGET_PATH}" << 'PY_EOF'
import json
import os
import sys

slug, bridge_path, write_mode, target_path = sys.argv[1:5]
org = os.environ.get("SCL_ORG", "").strip()

env_passthrough = {}
for key in (
    "SCL_ORG",
    "SCL_ORGS_DIR",
    "SCL_SECRET_PROVIDER",
    "SCL_GCP_PROJECT",
    "SCL_USE_GSM",
    "CLOUDSDK_ACTIVE_CONFIG_NAME",
    "SCL_GSM_SHARED_SECRET",
    "SCL_GSM_ADMIN_SECRET",
    "SCL_GSM_OPERATOR_SECRET",
    "SCL_ENV_FILE",
):
    val = os.environ.get(key)
    if val:
        env_passthrough[key] = val

def make_entry(service):
    args = ["--org", org, slug, service] if org else [slug, service]
    entry = {
        "command": bridge_path,
        "args": args,
    }
    if env_passthrough:
        entry["env"] = dict(env_passthrough)
    return entry

prefix = f"rw-{org}-{slug}" if org else f"rw-{slug}"
new_servers = {
    f"{prefix}-tmux": make_entry("tmux"),
    f"{prefix}-files": make_entry("files"),
}

if write_mode == "1":
    target_dir = os.path.dirname(os.path.abspath(target_path))
    os.makedirs(target_dir, exist_ok=True)
    data = {"mcpServers": {}}
    if os.path.exists(target_path):
        with open(target_path, "r", encoding="utf-8") as fh:
            raw = fh.read().strip()
            if raw:
                data = json.loads(raw)
    if not isinstance(data, dict):
        raise SystemExit(f"ERROR: {target_path} must contain a JSON object")
    servers = data.setdefault("mcpServers", {})
    if not isinstance(servers, dict):
        raise SystemExit(f"ERROR: mcpServers in {target_path} must be a JSON object")
    servers.update(new_servers)
    with open(target_path, "w", encoding="utf-8") as fh:
        json.dump(data, fh, indent=2)
        fh.write("\n")
    print(f"Updated {target_path} with: {', '.join(new_servers.keys())}")
else:
    print(json.dumps({"mcpServers": new_servers}, indent=2))
PY_EOF
