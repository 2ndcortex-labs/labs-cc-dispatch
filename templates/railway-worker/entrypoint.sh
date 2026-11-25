#!/usr/bin/env bash
set -euo pipefail

export WORKSPACE_DIR="${WORKSPACE_DIR:-/workspace}"
export TMUX_SESSION="${TMUX_SESSION:-claude-work}"
export CORHUB_REPO_URL="${CORHUB_REPO_URL:-https://github.com/2ndcortex-labs/corhub}"
export XDG_CONFIG_HOME="${XDG_CONFIG_HOME:-${WORKSPACE_DIR}/.config}"
export GIT_CONFIG_GLOBAL="${GIT_CONFIG_GLOBAL:-${XDG_CONFIG_HOME}/git/config}"
export CLAUDE_CONFIG_DIR="${CLAUDE_CONFIG_DIR:-${XDG_CONFIG_HOME}/claude}"

mkdir -p "${WORKSPACE_DIR}" "${XDG_CONFIG_HOME}/git" "${CLAUDE_CONFIG_DIR}"
chmod 700 "${XDG_CONFIG_HOME}" "${CLAUDE_CONFIG_DIR}"
[ -f "${GIT_CONFIG_GLOBAL}" ] || : > "${GIT_CONFIG_GLOBAL}"

# ---------------------------------------------------------------------------
# 1. Directive 2: Idempotent Claude Code Project Instance Setup in <root> (/workspace)
# ---------------------------------------------------------------------------
setup_corhub_instance() {
  local root="${WORKSPACE_DIR}"

  # If already set up on persistent volume, skip fresh clone
  if [ -d "${root}/corhub" ] || [ -e "${root}/CLAUDE.md" ]; then
    echo "[entrypoint] Existing instance detected in ${root} (corhub/ or CLAUDE.md present). Skipping fresh clone."
    if [ -f "${root}/corhub/skeleton/settings/settings.local.json" ] && [ ! -f "${root}/corhub/.claude/settings.local.json" ]; then
      mkdir -p "${root}/corhub/.claude"
      cp "${root}/corhub/skeleton/settings/settings.local.json" "${root}/corhub/.claude/settings.local.json"
      echo "[entrypoint] Backfilled missing ${root}/corhub/.claude/settings.local.json from skeleton."
    fi
    if [ -x "${root}/corhub/bin/corhub-github-auth" ] && command -v gh >/dev/null 2>&1; then
      if gh auth status >/dev/null 2>&1 && ! "${root}/corhub/bin/corhub-github-auth" --check >/dev/null 2>&1; then
        "${root}/corhub/bin/corhub-github-auth" --hookup || true
      fi
    fi
    return 0
  fi

  echo "[entrypoint] Setting up new Claude Code project instance in ${root}..."

  # Step 2: git clone https://github.com/2ndcortex-labs/corhub <root>/corhub (Default branch, no options)
  git clone "${CORHUB_REPO_URL}" "${root}/corhub"

  # Step 3: Copy <root>/corhub/skeleton/beacon/CLAUDE.md to <root>/CLAUDE.md
  if [ ! -f "${root}/corhub/skeleton/beacon/CLAUDE.md" ]; then
    echo "[entrypoint] ERROR: Missing template ${root}/corhub/skeleton/beacon/CLAUDE.md" >&2
    return 1
  fi
  cp "${root}/corhub/skeleton/beacon/CLAUDE.md" "${root}/CLAUDE.md"

  # Step 4: Copy <root>/corhub/skeleton/settings/settings.local.json to <root>/corhub/.claude/settings.local.json
  if [ ! -f "${root}/corhub/skeleton/settings/settings.local.json" ]; then
    echo "[entrypoint] ERROR: Missing template ${root}/corhub/skeleton/settings/settings.local.json" >&2
    return 1
  fi
  mkdir -p "${root}/corhub/.claude"
  cp "${root}/corhub/skeleton/settings/settings.local.json" "${root}/corhub/.claude/settings.local.json"

  # Step 5: Verify and record each result
  local commit_hash
  commit_hash="$(git -C "${root}/corhub" rev-parse HEAD)"

  local v_git="FAIL"
  [ -d "${root}/corhub/.git" ] && v_git="PASS"

  local v_beacon="FAIL"
  if [ -f "${root}/CLAUDE.md" ] \
    && [ "$(head -n 1 "${root}/CLAUDE.md" | tr -d '\r')" = "# Root beacon" ] \
    && cmp -s "${root}/CLAUDE.md" "${root}/corhub/skeleton/beacon/CLAUDE.md"; then
    v_beacon="PASS"
  fi

  local v_nexus="FAIL"
  if [ -d "${root}/corhub/nexus" ]; then
    local entries
    entries="$(ls -A "${root}/corhub/nexus")"
    [ "${entries}" = ".gitkeep" ] && v_nexus="PASS"
  fi

  local v_files="PASS"
  local missing_items=()
  for req in \
    "${root}/corhub/CLAUDE.md" \
    "${root}/corhub/bin/nexus-git" \
    "${root}/corhub/bin/corhub-github-auth" \
    "${root}/corhub/bin/corhub-git-credential" \
    "${root}/corhub/.claude/rules/roadwork-constitution.md" \
    "${root}/corhub/.claude/skills/MANIFEST" \
    "${root}/corhub/.claude/agents" \
    "${root}/corhub/skeleton/nexus" \
    "${root}/corhub/skeleton/settings/settings.local.json"; do
    if [ ! -e "${req}" ]; then
      v_files="FAIL"
      missing_items+=("${req}")
    fi
  done

  local v_no_nexus_git="FAIL"
  [ ! -e "${root}/corhub/.nexus-git" ] && v_no_nexus_git="PASS"

  local v_settings="FAIL"
  if [ -f "${root}/corhub/.claude/settings.local.json" ] \
    && [ -z "$(git -C "${root}/corhub" status --porcelain)" ]; then
    v_settings="PASS"
  fi

  local v_gh="FAIL"
  command -v gh >/dev/null 2>&1 && v_gh="PASS"

  {
    echo "=== Directive 2 Instance Report ==="
    echo "Root: ${root}"
    echo "Corhub Commit: ${commit_hash}"
    echo "Check 1 (<root>/corhub/.git/ is a directory): ${v_git}"
    echo "Check 2 (<root>/CLAUDE.md exists, line 1 is '# Root beacon', matches skeleton): ${v_beacon}"
    echo "Check 3 (<root>/corhub/nexus/ contains only .gitkeep): ${v_nexus}"
    echo "Check 4 (Required corhub files/dirs exist): ${v_files} ${missing_items[*]:-}"
    echo "Check 5 (<root>/corhub/.nexus-git/ does not exist): ${v_no_nexus_git}"
    echo "Check 6 (<root>/corhub/.claude/settings.local.json present & corhub worktree clean): ${v_settings}"
    echo "Check 7 (GitHub CLI 'gh' installed): ${v_gh}"
    echo ""
    echo "Launch command:"
    echo "cd ${root}/corhub/nexus && claude"
    echo "Note: Send any first message to run launch checks. On first run Claude Code asks for a nexus-<project> GitHub repo URL (new repo with only README.md on main, or an existing corhub project) and guides the human to run ${root}/corhub/bin/corhub-github-auth in a separate terminal (never paste tokens into Claude Code)."
  } | tee "${root}/.corhub-instance-report.txt"

  if [ "${v_git}" != "PASS" ] || [ "${v_beacon}" != "PASS" ] || [ "${v_nexus}" != "PASS" ] || [ "${v_files}" != "PASS" ] || [ "${v_no_nexus_git}" != "PASS" ] || [ "${v_settings}" != "PASS" ] || [ "${v_gh}" != "PASS" ]; then
    echo "[entrypoint] ERROR: Directive 2 verification failed!" >&2
    return 1
  fi
}

setup_corhub_instance

# ---------------------------------------------------------------------------
# 1b. Configure User-Level Claude Code Observational Hooks (${CLAUDE_CONFIG_DIR}/settings.json)
#     Stored on the persistent /workspace volume (strictly outside /workspace/corhub/
#     so corhub's git worktree stays clean) alongside interactive OAuth credentials.
# ---------------------------------------------------------------------------
configure_claude_hooks() {
  local config_dir="${CLAUDE_CONFIG_DIR:-${HOME}/.claude}"
  local settings_file="${config_dir}/settings.json"
  mkdir -p "${config_dir}"
  chmod 700 "${config_dir}"
  node - "${settings_file}" << 'NODE_EOF'
const fs = require('node:fs');
const settingsFile = process.argv[2];

let cfg = {};
if (fs.existsSync(settingsFile)) {
  try {
    const parsed = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
    if (parsed && typeof parsed === 'object') cfg = parsed;
  } catch {
    cfg = {};
  }
}

const hookEntry = [{ hooks: [{ type: 'command', command: 'node /app/claude-hook.mjs' }] }];
cfg.hooks = {
  ...(cfg.hooks && typeof cfg.hooks === 'object' ? cfg.hooks : {}),
  UserPromptSubmit: hookEntry,
  PreToolUse: hookEntry,
  Stop: hookEntry,
  PermissionRequest: hookEntry,
  Notification: hookEntry,
};

// Configure official Claude Code statusLine collector so exact 5h/7d plan usage & resets flow to telemetry.json
if (!cfg.statusLine || typeof cfg.statusLine !== 'object') {
  cfg.statusLine = { type: 'command', command: 'node /app/claude-statusline.mjs' };
}

// Default remoteControlAtStartup: true in persistent interactive auth mode (respects explicit false)
if (process.env.CLAUDE_CODE_OAUTH_TOKEN) {
  cfg.remoteControlAtStartup = false;
} else if (process.env.CLAUDE_REMOTE_CONTROL === '0') {
  cfg.remoteControlAtStartup = false;
} else if (cfg.remoteControlAtStartup === undefined) {
  cfg.remoteControlAtStartup = true;
}

fs.writeFileSync(settingsFile, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
NODE_EOF

  # Install user-level orchestration barge/resume slash-command skills in ${CLAUDE_CONFIG_DIR}/skills/
  # (strictly outside /workspace/corhub/ so corhub's git worktree stays clean).
  mkdir -p "${config_dir}/skills/cc-orchestration-barge" "${config_dir}/skills/cc-orchestration-resume"

  cat << 'SKILL_EOF' > "${config_dir}/skills/cc-orchestration-barge/SKILL.md"
---
name: cc-orchestration-barge
description: Suspend Antigravity orchestration so you can steer this Claude Code session manually (from Remote Control or /terminal) without interference.
---

The UserPromptSubmit hook has ALREADY activated the Antigravity orchestration suspension lock (`orchestration-lock.json`). Do NOT run shell commands to toggle the lock.

- If the user passed only `/cc-orchestration-barge` with no extra instructions, reply concisely with ONLY:
  `⏸ AG orchestration suspended — send /cc-orchestration-resume to hand control back.`
- If the user included an instruction after `/cc-orchestration-barge`, start your reply with that exact one-line banner and then handle their request normally.
SKILL_EOF

  cat << 'SKILL_EOF' > "${config_dir}/skills/cc-orchestration-resume/SKILL.md"
---
name: cc-orchestration-resume
description: Resume Antigravity orchestration after a manual barge-in session.
---

The UserPromptSubmit hook has ALREADY cleared the Antigravity orchestration suspension lock (`orchestration-lock.json`). Do NOT run shell commands to toggle the lock.

- If the user passed only `/cc-orchestration-resume`, reply concisely with ONLY:
  `▶ AG orchestration resumed — Antigravity can now control this session again.`
- If the user included a note after `/cc-orchestration-resume`, start your reply with that exact one-line banner and acknowledge their note briefly.
SKILL_EOF
}

configure_claude_hooks

if [ -n "${CLAUDE_CODE_OAUTH_TOKEN:-}" ]; then
  echo "[entrypoint] Claude auth mode: headless CLAUDE_CODE_OAUTH_TOKEN is set (Remote Control unavailable while set)."
elif [ -f "${CLAUDE_CONFIG_DIR}/.credentials.json" ]; then
  echo "[entrypoint] Claude auth mode: persistent interactive OAuth found in ${CLAUDE_CONFIG_DIR} (Remote Control ready)."
else
  echo "[entrypoint] Claude auth mode: persistent interactive OAuth (${CLAUDE_CONFIG_DIR}, Remote Control ready). Run 'claude auth login' once in /terminal to sign in."
fi

# ---------------------------------------------------------------------------
# 2. Ensure Persistent Tmux Session (claude-work) Rooted at <root>/corhub/nexus
# ---------------------------------------------------------------------------
LAUNCH_DIR="${WORKSPACE_DIR}/corhub/nexus"
[ -d "${LAUNCH_DIR}" ] || LAUNCH_DIR="${WORKSPACE_DIR}"

if ! tmux has-session -t "${TMUX_SESSION}" 2>/dev/null; then
  tmux new-session -d -s "${TMUX_SESSION}" -c "${LAUNCH_DIR}"
fi

# ---------------------------------------------------------------------------
# 3. Start Internal MCP & Web Terminal Services (Loopback Only)
# ---------------------------------------------------------------------------
echo "[entrypoint] Starting Supergateway (tmux-mcp) on 127.0.0.1:8001..."
supergateway \
  --stdio "npx -y tmux-mcp" \
  --port 8001 \
  --ssePath "/tmux/sse" \
  --messagePath "/tmux/message" &

echo "[entrypoint] Starting Supergateway (filesystem-mcp) on 127.0.0.1:8002..."
supergateway \
  --stdio "npx -y @modelcontextprotocol/server-filesystem ${WORKSPACE_DIR}" \
  --port 8002 \
  --ssePath "/files/sse" \
  --messagePath "/files/message" &

TERMINAL_TITLE="${PROJECT_SLUG:-${TMUX_SESSION}}"
echo "[entrypoint] Starting ttyd web terminal (${TERMINAL_TITLE}) on 127.0.0.1:7681..."
ttyd -i 127.0.0.1 -p 7681 -W -b /terminal -t "titleFixed=${TERMINAL_TITLE}" tmux attach-session -t "${TMUX_SESSION}" &

# ---------------------------------------------------------------------------
# 4. Start Internal Auth & Routing Gateway on 127.0.0.1:8080
# ---------------------------------------------------------------------------
echo "[entrypoint] Starting gateway.mjs on 127.0.0.1:8080..."
PORT=8080 node /app/gateway.mjs &
GATEWAY_PID=$!

# ---------------------------------------------------------------------------
# 5. Start Outbound Cloudflare Tunnel (if CF_TUNNEL_TOKEN is configured)
# ---------------------------------------------------------------------------
if [ -n "${CF_TUNNEL_TOKEN:-}" ]; then
  echo "[entrypoint] Starting cloudflared tunnel..."
  cloudflared tunnel --no-autoupdate run --token "${CF_TUNNEL_TOKEN}" &
fi

wait "${GATEWAY_PID}"
