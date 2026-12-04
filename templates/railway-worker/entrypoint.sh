#!/usr/bin/env bash
set -euo pipefail

export WORKSPACE_DIR="${WORKSPACE_DIR:-/workspace}"
export PREVIEW_DIR="${PREVIEW_DIR:-${WORKSPACE_DIR}/preview}"
if [ -n "${PROJECT_SLUG:-}" ] && [ -n "${CF_DOMAIN:-}" ] && [ -z "${PREVIEW_URL:-}" ]; then
  CLEAN_CF_DOMAIN="$(printf '%s' "${CF_DOMAIN}" | tr -d '\r\n ' | sed -E 's/^\*\.//')"
  export PREVIEW_URL="https://${PROJECT_SLUG}-preview.${CLEAN_CF_DOMAIN}"
fi
export TMUX_SESSION="${TMUX_SESSION:-claude-work}"
export WORKER_FLAVOR="$(printf '%s' "${WORKER_FLAVOR:-roadwork}" | tr '[:upper:]' '[:lower:]')"
case "${WORKER_FLAVOR}" in
  bare|utility|solo|express) export WORKER_FLAVOR="bare" ;;
  *) export WORKER_FLAVOR="corhub" ;;
esac
export CORHUB_REPO_URL="${CORHUB_REPO_URL:-https://github.com/2ndcortex-labs/corhub}"
export XDG_CONFIG_HOME="${XDG_CONFIG_HOME:-${WORKSPACE_DIR}/.config}"
export GIT_CONFIG_GLOBAL="${GIT_CONFIG_GLOBAL:-${XDG_CONFIG_HOME}/git/config}"
export CLAUDE_CONFIG_DIR="${CLAUDE_CONFIG_DIR:-${XDG_CONFIG_HOME}/claude}"
if [ -z "${CREW_SECRETS_FILE:-}" ]; then
  if [ -d /run ] && [ -w /run ]; then
    export CREW_SECRETS_FILE="/run/crew-secrets.env"
  else
    export CREW_SECRETS_FILE="${XDG_CONFIG_HOME}/crew-secrets.env"
  fi
fi

mkdir -p "${WORKSPACE_DIR}" "${PREVIEW_DIR}" "${XDG_CONFIG_HOME}/git" "${CLAUDE_CONFIG_DIR}"
chmod 700 "${XDG_CONFIG_HOME}" "${CLAUDE_CONFIG_DIR}"
[ -f "${GIT_CONFIG_GLOBAL}" ] || : > "${GIT_CONFIG_GLOBAL}"

# Auto-source hot-injected per-crew tooling secrets in interactive & non-interactive bash shells
if [ ! -f "${CREW_SECRETS_FILE}" ]; then
  mkdir -p "$(dirname "${CREW_SECRETS_FILE}")"
  : > "${CREW_SECRETS_FILE}"
  chmod 600 "${CREW_SECRETS_FILE}"
fi
export BASH_ENV="${CREW_SECRETS_FILE}"
if [ -d /root ] && [ -w /root ]; then
  if ! grep -Fq "CREW_SECRETS_FILE" /root/.bashrc 2>/dev/null; then
    printf '\n[ -r "${CREW_SECRETS_FILE:-/run/crew-secrets.env}" ] && . "${CREW_SECRETS_FILE:-/run/crew-secrets.env}"\n' >> /root/.bashrc
  fi
fi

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
    && cmp -s "${root}/corhub/.claude/settings.local.json" "${root}/corhub/skeleton/settings/settings.local.json" \
    && [ -z "$(git -C "${root}/corhub" status --short)" ]; then
    v_settings="PASS"
  fi

  local v_gh="FAIL"
  command -v gh >/dev/null 2>&1 && v_gh="PASS"

  local tool_node_version tool_gh_version tool_gh_auth_status
  if command -v node >/dev/null 2>&1; then
    tool_node_version="$(node --version 2>&1 || true)"
  else
    tool_node_version="MISSING"
  fi
  if command -v gh >/dev/null 2>&1; then
    tool_gh_version="$(gh --version 2>&1 | head -n 1 || true)"
    tool_gh_auth_status="$(gh auth status 2>&1 | tr '\n' ' ' | sed -E 's/[[:space:]]+/ /g; s/^[[:space:]]+//; s/[[:space:]]+$//' || true)"
  else
    tool_gh_version="MISSING"
    tool_gh_auth_status="N/A (gh not installed)"
  fi

  {
    echo "=== Directive 2 Instance Report ==="
    echo "Root: ${root}"
    echo "Corhub Commit: ${commit_hash}"
    echo "Check 1 (<root>/corhub/.git/ is a directory): ${v_git}"
    echo "Check 2 (<root>/CLAUDE.md exists, line 1 is '# Root beacon', matches skeleton): ${v_beacon}"
    echo "Check 3 (<root>/corhub/nexus/ contains only .gitkeep): ${v_nexus}"
    echo "Check 4 (Required corhub files/dirs exist): ${v_files} ${missing_items[*]:-}"
    echo "Check 5 (<root>/corhub/.nexus-git/ does not exist): ${v_no_nexus_git}"
    echo "Check 6 (<root>/corhub/.claude/settings.local.json matches skeleton & git status --short empty): ${v_settings}"
    echo "Check 7 (GitHub CLI 'gh' installed): ${v_gh}"
    echo ""
    echo "Tool checks (Step 6):"
    echo "  node --version: ${tool_node_version}"
    echo "  gh --version:   ${tool_gh_version}"
    echo "  gh auth status: ${tool_gh_auth_status}"
    echo ""
    echo "Next steps:"
    echo "- Have a GitHub repository ready named nexus-<project> holding only README.md on main (or an existing corhub project)."
    echo "- Launch from ${root}/corhub/nexus and send any first message:"
    echo "  cd ${root}/corhub/nexus && claude"
    echo "- If gh is not logged in, authenticate via /github-auth or run ${root}/corhub/bin/corhub-github-auth in a second terminal (never paste tokens into Claude Code)."
    echo "- Approve Claude Code's out-of-folder permission prompt when it first reads outside nexus/."
    echo "- After init, verify the 'Terse bullets' style via /output-style, optionally add target/reference repos, and optionally enable Remote Control."
  } | tee "${root}/.corhub-instance-report.txt"

  if [ "${v_git}" != "PASS" ] || [ "${v_beacon}" != "PASS" ] || [ "${v_nexus}" != "PASS" ] || [ "${v_files}" != "PASS" ] || [ "${v_no_nexus_git}" != "PASS" ] || [ "${v_settings}" != "PASS" ] || [ "${v_gh}" != "PASS" ]; then
    echo "[entrypoint] ERROR: Directive 2 verification failed!" >&2
    return 1
  fi
}

if [ "${WORKER_FLAVOR}" = "bare" ]; then
  echo "[entrypoint] WORKER_FLAVOR=bare — skipping corhub setup (empty ${WORKSPACE_DIR})."
else
  setup_corhub_instance
fi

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

// Default remoteControlAtStartup: true ONLY in persistent interactive claude.ai OAuth mode
const hasApiKey = Boolean(String(process.env.ANTHROPIC_API_KEY || '').trim());
const hasGatewayAuth = Boolean(String(process.env.ANTHROPIC_BASE_URL || '').trim() && String(process.env.ANTHROPIC_AUTH_TOKEN || '').trim());
const isApiBilled = hasApiKey || hasGatewayAuth;
if (isApiBilled || process.env.CLAUDE_CODE_OAUTH_TOKEN) {
  cfg.remoteControlAtStartup = false;
} else if (process.env.CLAUDE_REMOTE_CONTROL === '0') {
  cfg.remoteControlAtStartup = false;
} else {
  cfg.remoteControlAtStartup = true;
}

// Default promptSuggestionEnabled to false (saves background tokens; toggleable from the /terminal bar)
if (typeof cfg.promptSuggestionEnabled !== 'boolean') {
  cfg.promptSuggestionEnabled = false;
}

fs.writeFileSync(settingsFile, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
NODE_EOF

  # Park consumer OAuth .credentials.json in API/OpenRouter mode so Claude Code can NEVER
  # silently fall back to a personal claude.ai subscription; restore it automatically in interactive mode.
  local is_api_billed=0
  if [ -n "${ANTHROPIC_API_KEY:-}" ] || { [ -n "${ANTHROPIC_BASE_URL:-}" ] && [ -n "${ANTHROPIC_AUTH_TOKEN:-}" ]; }; then
    is_api_billed=1
  fi
  if [ "${is_api_billed}" -eq 1 ]; then
    if [ -f "${config_dir}/.credentials.json" ]; then
      mv -f "${config_dir}/.credentials.json" "${config_dir}/.credentials.json.paused"
      chmod 600 "${config_dir}/.credentials.json.paused" 2>/dev/null || true
    fi
  elif [ -z "${CLAUDE_CODE_OAUTH_TOKEN:-}" ]; then
    if [ ! -f "${config_dir}/.credentials.json" ] && [ -f "${config_dir}/.credentials.json.paused" ]; then
      mv -f "${config_dir}/.credentials.json.paused" "${config_dir}/.credentials.json"
      chmod 600 "${config_dir}/.credentials.json" 2>/dev/null || true
    fi
  fi

  # Install user-level Super pause/resume & /preview slash-command skills in ${CLAUDE_CONFIG_DIR}/skills/
  # (strictly outside /workspace/corhub/ so corhub's git worktree stays clean).
  # Cleanly remove any legacy cc-orchestration-* / cc-chauf-* skill folders on persistent volumes.
  rm -rf \
    "${config_dir}/skills/cc-orchestration-barge" \
    "${config_dir}/skills/cc-orchestration-resume" \
    "${config_dir}/skills/cc-chauf-barge" \
    "${config_dir}/skills/cc-chauf-resume"
  mkdir -p "${config_dir}/skills/cc-super-pause" "${config_dir}/skills/cc-super-resume" "${config_dir}/skills/preview"

  cat << 'SKILL_EOF' > "${config_dir}/skills/preview/SKILL.md"
---
name: preview
description: Publish an HTML page, report, mockup, diagram, screenshot, PDF, or live dev server to this crew's private Operator Review preview URL.
---

This crew has a private, tunnel-protected Operator Review preview surface:
- **Static Review Drop Folder:** `/workspace/preview/` (persisted across restarts). Save standalone HTML pages, interactive reports, mockups, SVGs, screenshots, PDFs, or static site folders (`<name>/index.html`) here. They appear automatically as clickable links on the Dispatch card, in `/terminal` bar, and in the preview gallery (`/__files/`).
- **Live Dev Server Auto-Proxy:** Start any local web app on `127.0.0.1` port `3000`, `5173`, `4321`, `8000`, `4000`, or `8088` (Vite, Next.js, Astro, FastAPI, etc.). It is automatically proxied (HTTP + WebSocket HMR) at the root of the preview URL (`$PREVIEW_URL` when set) and linked on Dispatch and the `/terminal` bar.

When the user asks for a preview or visual review:
1. For reports, mockups, diagrams, screenshots, or static pages: write clean, self-contained files into `/workspace/preview/` (use descriptive filenames like `architecture-review.html` or `landing-mockup/index.html`).
2. For interactive web apps: run the dev server bound to `127.0.0.1` on port `3000` or `5173` (backgrounded cleanly so it stays up).
3. Reply with the exact file path in `/workspace/preview/` (or local port) and the `$PREVIEW_URL` link if set.
SKILL_EOF

  cat << 'SKILL_EOF' > "${config_dir}/skills/cc-super-pause/SKILL.md"
---
name: cc-super-pause
description: Pause Super oversight so you can steer this Claude Code session manually (from Remote Control or /terminal) without interference.
---

The UserPromptSubmit hook has ALREADY activated the Super pause lock (`orchestration-lock.json`). Do NOT run shell commands to toggle the lock.

- If the user passed only `/cc-super-pause` with no extra instructions, reply concisely with ONLY:
  `⏸ Super paused — send /cc-super-resume to hand control back.`
- If the user included an instruction after `/cc-super-pause`, start your reply with that exact one-line banner and then handle their request normally.
SKILL_EOF

  cat << 'SKILL_EOF' > "${config_dir}/skills/cc-super-resume/SKILL.md"
---
name: cc-super-resume
description: Resume Super oversight after a manual operator session.
---

The UserPromptSubmit hook has ALREADY cleared the Super pause lock (`orchestration-lock.json`). Do NOT run shell commands to toggle the lock.

- If the user passed only `/cc-super-resume`, reply concisely with ONLY:
  `▶ Super resumed — Super can now lead this session again.`
- If the user included a note after `/cc-super-resume`, start your reply with that exact one-line banner and acknowledge their note briefly.
SKILL_EOF
}

configure_preview_guidance() {
  local config_dir="${CLAUDE_CONFIG_DIR:-${HOME}/.claude}"
  local preview_dir="${PREVIEW_DIR:-${WORKSPACE_DIR:-/workspace}/preview}"
  mkdir -p "${config_dir}" "${preview_dir}"
  node - "${config_dir}/CLAUDE.md" "${preview_dir}" "${PREVIEW_URL:-}" << 'PREVIEW_NODE_EOF'
  const fs = require('node:fs');
  const [claudeMdPath, previewDir, previewUrl] = process.argv.slice(2);
  const startMarker = '<!-- CC-PREVIEW:START -->';
  const endMarker = '<!-- CC-PREVIEW:END -->';
  const urlNote = previewUrl ? ` (\`${previewUrl}\`)` : '';
  const block = [
    startMarker,
    '## Operator Review & Web Preview',
    `- **Saved web docs & visual artifacts:** Save HTML reports, mockups, diagrams, screenshots, PDFs, or static bundles to \`${previewDir}/\` — they persist across restarts and automatically appear as private review links on the dashboard${urlNote}.`,
    `- **Live web apps:** Start any dev server on \`127.0.0.1\` port \`3000\`, \`5173\`, \`4321\`, or \`8000\` — it is automatically proxied privately${urlNote} with live reload.`,
    endMarker,
  ].join('\n');

  let existing = '';
  if (fs.existsSync(claudeMdPath)) {
    try { existing = fs.readFileSync(claudeMdPath, 'utf8'); } catch { existing = ''; }
  }
  const re = new RegExp(`${startMarker}[\\s\\S]*?${endMarker}`, 'm');
  const next = re.test(existing)
    ? existing.replace(re, block)
    : (existing.trim() ? `${existing.trimEnd()}\n\n${block}\n` : `${block}\n`);
  fs.writeFileSync(claudeMdPath, next, { mode: 0o600 });
PREVIEW_NODE_EOF
}

configure_claude_hooks
configure_preview_guidance

if [ -n "${ANTHROPIC_BASE_URL:-}" ] && [ -n "${ANTHROPIC_AUTH_TOKEN:-}" ]; then
  echo "[entrypoint] Claude billing mode: gateway/OpenRouter (${ANTHROPIC_BASE_URL}; Remote Control disabled; consumer OAuth parked)."
elif [ -n "${ANTHROPIC_API_KEY:-}" ]; then
  echo "[entrypoint] Claude billing mode: Anthropic API key (pay-as-you-go; Remote Control disabled; consumer OAuth parked)."
elif [ -n "${CLAUDE_CODE_OAUTH_TOKEN:-}" ]; then
  echo "[entrypoint] Claude billing mode: headless CLAUDE_CODE_OAUTH_TOKEN (Remote Control unavailable while set)."
elif [ -f "${CLAUDE_CONFIG_DIR}/.credentials.json" ]; then
  echo "[entrypoint] Claude billing mode: interactive claude.ai OAuth found in ${CLAUDE_CONFIG_DIR} (Remote Control ready)."
else
  echo "[entrypoint] Claude billing mode: interactive claude.ai OAuth (${CLAUDE_CONFIG_DIR}, Remote Control ready). Run 'claude auth login' once in /terminal to sign in."
fi

# ---------------------------------------------------------------------------
# 2. Ensure Persistent Tmux Session (claude-work) Rooted at launch dir
# ---------------------------------------------------------------------------
if [ "${WORKER_FLAVOR}" = "bare" ]; then
  LAUNCH_DIR="${WORKSPACE_DIR}"
else
  LAUNCH_DIR="${WORKSPACE_DIR}/corhub/nexus"
  [ -d "${LAUNCH_DIR}" ] || LAUNCH_DIR="${WORKSPACE_DIR}"
fi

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
