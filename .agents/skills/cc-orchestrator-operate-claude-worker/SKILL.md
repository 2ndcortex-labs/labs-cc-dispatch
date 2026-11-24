---
name: cc-orchestrator-operate-claude-worker
description: Attach to and operate an existing isolated Railway Claude Code worker project (<project-slug>) over its Cloudflare Tunnel MCP endpoints (/tmux, /files, /terminal).
---

# Skill: Operate Claude Worker (`<project-slug>`)

## 1. Bind Chat Session to `<project-slug>`
Verify operator credentials and save the session parameters to `/tmp/cce-session-${SCL_ORG:-default}-${PROJECT_SLUG}.env`:

    export PATH="/workspace/.onboarding/bin:${HOME}/.local/bin:${PATH}"
    export PROJECT_SLUG="<project-slug>"
    # If operating across multiple orgs, also set: export SCL_ORG="<org>"
    source ./scripts/load-env.sh
    ./scripts/cce-init.sh --mode operate --skip-cli --skip-validate

    SESSION_FILE="/tmp/cce-session-${SCL_ORG:-default}-${PROJECT_SLUG}.env"
    if [ -f "${SESSION_FILE}" ]; then
      source "${SESSION_FILE}"
    fi

    CLEAN_DOMAIN=$(printf '%s' "${SCL_CF_DOMAIN}" | tr -d '\r\n ' | sed -E 's/^\*\.//')
    export WORKER_HOST="${PROJECT_SLUG}.${CLEAN_DOMAIN}"
    export WORKER_URL="https://${WORKER_HOST}"

    if [ -n "${SCL_MCP_BASE_SECRET:-}" ]; then
      export WORKER_TOKEN="$(./scripts/derive-token.sh "${PROJECT_SLUG}")"
    else
      export WORKER_TOKEN="${SCL_MCP_BEARER_TOKEN}"
    fi

    cat <<EOF2 > "${SESSION_FILE}"
    export SCL_ORG="${SCL_ORG:-}"
    export PROJECT_SLUG="${PROJECT_SLUG}"
    export WORKER_HOST="${WORKER_HOST}"
    export WORKER_URL="${WORKER_URL}"
    export WORKER_TOKEN="${WORKER_TOKEN}"
    export NEXUS_GIT_REMOTE="${NEXUS_GIT_REMOTE:-}"
    EOF2

## 2. Verify Worker Health
Check that the worker container and Cloudflare Tunnel are online:

    source "/tmp/cce-session-${SCL_ORG:-default}-${PROJECT_SLUG}.env"
    curl -fsSL "${WORKER_URL}/health" \
      -H "CF-Access-Client-Id: ${SCL_CF_ACCESS_CLIENT_ID}" \
      -H "CF-Access-Client-Secret: ${SCL_CF_ACCESS_CLIENT_SECRET}"

If `/health` is unreachable (`530` / `404`), check whether `rw-${PROJECT_SLUG}` exists in Railway (`RAILWAY_API_TOKEN="${SCL_RAILWAY_API_TOKEN}" railway list`) and ask the user if they want to bootstrap `<project-slug>` using `.agents/skills/cc-orchestrator-bootstrap-railway-project/SKILL.md`.

## 3. Directive 2 Instance Layout & Launching Claude Code
Every worker volume (`/workspace`) is structured according to Directive 2 and `corhub`:
- `/workspace/CLAUDE.md` — Root beacon (`# Root beacon`, byte-identical to `corhub/skeleton/beacon/CLAUDE.md`) that stops Claude if launched outside `corhub/nexus/` and checks that `corhub/CLAUDE.md` loaded in full.
- `/workspace/corhub/` — Full clone of `2ndcortex-labs/corhub`.
- `/workspace/corhub/.claude/settings.local.json` — Machine settings copied from `skeleton/settings/settings.local.json` at container boot (gitignored by `corhub`; selects the `"Terse bullets"` output style and stores Claude Code folder approvals).
- `/workspace/corhub/nexus/` — The project folder where `claude-work` tmux starts and where Claude Code MUST be launched.
- `/workspace/<target-repo>/` — Sibling target repositories added via `/corhub-target-repo-setup` (repositories this project works on).
- `/workspace/reference/<ref-repo>/` — Read-only shallow clones added via `/corhub-reference-repo-setup`.
- `/workspace/.config/` — Persistent `XDG_CONFIG_HOME` + `GIT_CONFIG_GLOBAL` (`0700`) storing `gh` auth and `corhub-git-credential` per-owner tokens across container restarts.
- `/workspace/.config/claude/` — Persistent `CLAUDE_CONFIG_DIR` (`0700`) storing interactive Claude Code OAuth credentials (`.credentials.json`), session history, and observational `settings.json` hooks across redeploys—enabling Claude Code Remote Control (`/remote-control`).
- `/workspace/.corhub-instance-report.txt` — Verification report generated on first container boot.

**First-Attach Check, Persistent Claude Login, & Launch Command:**
1. Inspect `/workspace/.corhub-instance-report.txt` via `/files` MCP to confirm all 7 Directive 2 checks passed (including machine settings and `gh` CLI availability).
2. **One-time Persistent Claude Code Login (Default — Remote Control Ready):**
   - Workers default to persistent interactive Claude OAuth (`CLAUDE_CONFIG_DIR=/workspace/.config/claude`) rather than `CLAUDE_CODE_OAUTH_TOKEN`, so credentials survive redeploys and **`/remote-control`** works from the Claude mobile app or `claude.ai/code`.
   - Before launching Claude Code (or if Claude prompts to sign in), check if `/workspace/.config/claude/.credentials.json` exists via `/files` MCP (or see if Claude asks for login in `/tmux`). If not signed in yet, guide the user:
     1. Open **`https://${WORKER_HOST}/terminal`** in your browser.
     2. Run `claude auth login` and choose **claude.ai** subscription.
     3. Open the printed OAuth URL in your browser, approve sign-in, copy the one-time verification code, and paste it back into `/terminal`.
     4. Return here and say **`done`** (the login is now persisted in `/workspace/.config/claude/` across future restarts and redeploys).
   - *(Optional Remote Control: Once Claude Code is running interactively in `claude-work`, the user can run `/remote-control` (or `/rc`) in `/terminal` or via the orchestrator to mirror the live session to their phone or `claude.ai/code`.)*
3. Always launch Claude Code inside the `claude-work` tmux session from `/workspace/corhub/nexus` using the exact command:

       cd /workspace/corhub/nexus && claude

4. **First-Run Project Initialization, GitHub Auth, & Repo Setup:**
   - Send any first message to Claude Code to trigger `corhub`'s 8 launch checks (L1–L8).
   - **Project repository URL (`nexus-<project-slug>`):** Supply `NEXUS_GIT_REMOTE` if already collected during bootstrap; otherwise check whether you have authenticated GitHub access (`gh auth status`, a connected GitHub MCP/tool, or `git credential fill` for `host=github.com` verified against `https://api.github.com/user`): if available, ask whether to create a new `nexus-<project-slug>` repo (with only `README.md` on `main`—verify `default_branch == "main"` after creation, and remind the user they will still need a fine-grained PAT scoped to it in `/terminal`) or have them provide the repo URL; if unavailable, explicitly note that you are unable to create a repo due to no GitHub access and ask them to provide the `nexus-<project-slug>` repo URL (a new repo holding **only `README.md`** on `main`—empty repos are refused—or an existing initialized `nexus-` project).
   - **Interactive GitHub Auth (NEVER paste tokens into chat or Claude Code — use the `/github-auth` browser page!):**
     Whenever `corhub` halts at credential check (first-run `nexus-<project-slug>` login, or later when adding a private repo under another GitHub owner), guide the user step-by-step using the worker's password-masked **`/github-auth`** web page (no terminal window or `Ctrl-b c` needed!):

     **Case A — Granting worker `<project-slug>` primary access to `<owner>/nexus-<project-slug>` (first-run initialization):**
     Give the user these exact steps (filling in real `<owner>`, `<project-slug>`, and the pre-filled link):
     1. **Create a Fine-Grained GitHub Token scoped ONLY to `<owner>/nexus-<project-slug>`:**
        - Open https://github.com/settings/personal-access-tokens/new
        - **Token name:** `corhub-nexus-<project-slug>`
        - **Resource owner:** `<owner>` (e.g. `2ndcortex-labs`)
        - **Expiration:** Pick an expiry (e.g. 90 days)
        - **Repository access:** Choose **Only select repositories** → select **`<owner>/nexus-<project-slug>`**
        - **Repository permissions:** Set **Contents** → **Read and write** *(Metadata: Read-only is auto-selected)*
        - Click **Generate token** and copy the `github_pat_...` token *(never paste it into chat)*.
     2. **Grant `<project-slug>` access via its pre-filled repo-access page:**
        - Open **`https://${WORKER_HOST}/github-auth?mode=primary&purpose=nexus&repo=https://github.com/<owner>/nexus-<project-slug>`** in your browser (Cloudflare Access will verify your login).
        - Confirm the page shows **Worker: `<project-slug>`** and **Repo: `<owner>/nexus-<project-slug>`**, paste the token into the masked **GitHub Fine-Grained Token** box, and click **Grant `<project-slug>` access to `<owner>/nexus-<project-slug>`**.
        - Wait for the green banner confirming **`Worker '<project-slug>' now has verified access to <owner>/nexus-<project-slug>`**.
     3. **Come back here and say `done`** — then send `done` to Claude Code via `./scripts/send-and-wait.sh "${PROJECT_SLUG}" "done"` so initialization continues automatically.

     **Case B — Granting `<project-slug>` access to a Target or private Reference repo under the SAME GitHub owner:**
     - Tell the user to open their existing fine-grained token on GitHub (**Settings → Developer settings → Personal access tokens → Fine-grained tokens → Edit**), add `<owner>/<repo>` under **Repository access**, and save. **No re-entry on `/github-auth` is needed**—just say `done`!

     **Case C — Granting `<project-slug>` access to a Target or private Reference repo under a DIFFERENT GitHub owner:**
     1. Guide the user to create a fine-grained token at https://github.com/settings/personal-access-tokens/new with **Resource owner** set to `<other-owner>`, **Repository access** limited to `<other-owner>/<repo>`, and **Contents** set to **Read and write** (for a Target Repo) or **Read-only** (for a Reference Repo).
     2. Give them the **pre-filled link**:
        - Target repo: **`https://${WORKER_HOST}/github-auth?mode=owner&purpose=target&repo=<plain-repo-url>`**
        - Reference repo: **`https://${WORKER_HOST}/github-auth?mode=owner&purpose=reference&repo=<plain-repo-url>`**
        They confirm the worker & repo pills, paste the token, click **Grant `<project-slug>` access to `<other-owner>/<repo>`**, wait for the green verified banner, and say `done`.

     *(Optional CLI fallback: the user can still open `https://${WORKER_HOST}/terminal`, press `Ctrl-b c`, and run `/workspace/corhub/bin/corhub-github-auth` if they prefer a terminal.)*
   - **Target & Reference Repos:** After `nexus/` initializes, `corhub` notes the `"Terse bullets"` output style and prompts to add a **Target Repository** (`/corhub-target-repo-setup`, which also runs `git push --dry-run` to verify write access) and any **Reference Repositories** (`/corhub-reference-repo-setup`, read-only clones under `/workspace/reference/`).
   - **Out-of-folder permissions:** Claude Code will ask permission the first time the session reaches a folder outside `nexus/` (such as a target or reference repo), which the operator/human approves.

## 4. Execute Remote MCP Tools (`/tmux` & `/files`)

### Option A: Shell helper (`scripts/mcp-call.sh` — works in both Codex Cloud and Antigravity / Gemini CLI)
Use `./scripts/mcp-call.sh` to list or call MCP tools on the worker over SSE/JSON-RPC:

- **List available tools on `/tmux` or `/files`:**

      ./scripts/mcp-call.sh "${PROJECT_SLUG}" tmux tools/list '{}'
      ./scripts/mcp-call.sh "${PROJECT_SLUG}" files tools/list '{}'

- **Read the Directive 2 verification report via `/files`:**

      ./scripts/mcp-call.sh "${PROJECT_SLUG}" files tools/call '{"name":"read_file","arguments":{"path":"/workspace/.corhub-instance-report.txt"}}'

- **Call a tool on `/tmux` (e.g., launch Claude or run a shell command in pane `%0`):**

      ./scripts/mcp-call.sh "${PROJECT_SLUG}" tmux tools/call '{"name":"execute-command","arguments":{"paneId":"%0","command":"cd /workspace/corhub/nexus && claude","rawMode":true}}'

### Option B: Native MCP Servers in Antigravity / Gemini CLI (Zero Secrets on Disk)
Register the worker's `/tmux` and `/files` endpoints in `~/.gemini/config/mcp_config.json` via `scripts/mcp-bridge.sh` (which loads `SCL_*` live from Google Secret Manager or shell env and derives the bearer token in memory):

    ./scripts/mcp-config.sh "${PROJECT_SLUG}" --write

*(Run without `--write` to preview the JSON snippet first.)*

## 5. Event-Driven Turn Loop (Knowing When Claude Code Finishes or Needs Input)
Every worker container installs non-blocking Claude Code lifecycle hooks in `/workspace/.config/claude/settings.json` (`CLAUDE_CONFIG_DIR`, outside `/workspace/corhub/` so `corhub` stays clean) and exposes authenticated `GET /claude-state` and `GET /claude-state/wait` endpoints on `gateway.mjs`.

**Recommended single-step interactive loop (1 agent call per turn, zero polling):**
1. **First-launch note:** Right after launching `cd /workspace/corhub/nexus && claude`, wait ~5 seconds and capture the tmux pane once to clear any one-time startup/trust dialog before hooks take over.
2. **Send a prompt AND wait for Claude's reply in one step:**

       ./scripts/send-and-wait.sh "${PROJECT_SLUG}" "Your next prompt for Claude Code" --max-wait 300

   *(For prompts with quotes or special characters, pipe via `--stdin`. Multiline newlines are collapsed to spaces by default so tmux does not submit prematurely; pass `--keep-newlines` only if needed.)*
   - **When `state` is `"idle"` (`Stop` hook, exit `0`):** `lastMessage` contains Claude Code's clean final reply directly from its transcript—read it and decide your next prompt!
   - **When `state` is `"waiting_permission"` or `"waiting_input"` (`PermissionRequest` / `Notification` hook, exit `0`):** Capture the `claude-work` tmux pane via `/tmux` MCP to view the exact interactive dialog (e.g., folder permission or question) and either respond or notify the human.
   - **When exit code is `42` (`state: "paused_by_human"` / `orchestrationPaused: true`) or `/tmux` returns `423 Locked`:** **STOP sending prompts immediately!** The human barged in (via Claude Remote Control, `/terminal`, `/cc-orchestration-barge`, or `https://${WORKER_HOST}/control`).
     - **Never call `POST /orchestration/resume` on your own** or try to bypass the lock.
     - Report concisely to the user: *"⏸ Orchestration on `<project-slug>` is suspended (human barge-in active). Standing by — send `/cc-orchestration-resume` in Claude, click Resume on `https://${WORKER_HOST}/control`, or let me know when to continue."*
     - Read-only inspection (`capture-pane`, `/files`, `GET /claude-state`) remains allowed while paused. If the user asks you to wait automatically for them to finish, run `./scripts/wait-for-claude.sh "${PROJECT_SLUG}" --wait-for-resume --max-wait 300`.
   - **If exit code is `124` (timeout):** The prompt **was already sent**—do **not** re-run `send-and-wait.sh` (that would double-send). Instead, capture the tmux pane or resume waiting with `./scripts/wait-for-claude.sh "${PROJECT_SLUG}" --after-seq <seq>`.

*(Fine-grained control: `./scripts/wait-for-claude.sh "${PROJECT_SLUG}" --state`, `--after-seq <N>`, and `--wait-for-resume` remain available whenever you send input manually or pause for a human barge-in.)*

## 6. Human Web Terminal (`/terminal`) & Orchestration Control (`/control`)
- Share **`https://${WORKER_HOST}/terminal`** when the user wants to view or type in the live `claude-work` tmux session in their browser.
- Share **`https://${WORKER_HOST}/control`** when the user wants a one-tap mobile/browser toggle to suspend or resume AG orchestration (even while Claude is mid-turn). Direct prompts sent from Claude Remote Control or `/terminal` also trigger **Auto-Barge** automatically (announcing `⏸ AG orchestration suspended` in chat), and the user can send `/cc-orchestration-barge` or `/cc-orchestration-resume` directly in Claude chat.
