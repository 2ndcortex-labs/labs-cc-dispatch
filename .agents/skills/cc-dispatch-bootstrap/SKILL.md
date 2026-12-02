---
name: cc-dispatch-bootstrap
description: Provision a brand-new isolated Railway crew (cc-<project-slug>), persistent /workspace volume, Cloudflare Tunnel, and super-docs stubs, deploy templates/railway-worker, and attach.
---

# Skill: Bootstrap Isolated Railway Project (`<project-slug>`)

## 0. Directive 2 Pre-Note: `<project-slug>`, `nexus-<project-slug>` GitHub Repo, & Per-Owner Auth
Per `corhub` (`README.md` / `CLAUDE.md`), the Claude Code session launched inside `/workspace/corhub/nexus` runs its 8 launch checks on the first message and asks for the project's GitHub repository URL (`nexus-<project-slug>`):
- **Repository Requirements (Enforced by `corhub`):**
  - The repository name **must begin with `nexus-`** (e.g., `nexus-<project-slug>`).
  - For a **new project**: default branch `main` holding **only `README.md`** (tick *"Add a README file"*, leave `.gitignore` and licence at None). **An empty repository is refused.**
  - For an **existing project**: default branch `main` already holding `CLAUDE.md`, `.gitignore`, `roadwork/`, and `docs/`.
- **Persistent Interactive Claude Auth (Default — Remote Control Ready):** Do **not** inject `CLAUDE_CODE_OAUTH_TOKEN` into `railway variable set` by default. Every worker persists `CLAUDE_CONFIG_DIR=/workspace/.config/claude` on its `/workspace` volume; the human signs in once via `claude auth login` in `/terminal`, which survives redeploys and enables `/remote-control` (Claude web/mobile app). *(Only set `CLAUDE_CODE_OAUTH_TOKEN=${SCL_CLAUDE_CODE_OAUTH_TOKEN}` if the user explicitly asks for headless-only mode, which disables Remote Control.)*
- **Pre-Launch GitHub Project FGT (During Stand-Up, Prior to First Run of Claude):** Do not inject a GitHub PAT into `railway variable set`. Instead, as soon as the worker passes `/health` (Step 5 below, **before** launching Claude Code), guide the human to grant `<project-slug>` access to `<owner>/nexus-<project-slug>` via the password-masked web page at `https://<project-slug>.${SCL_CF_DOMAIN}/github-auth?mode=primary&purpose=nexus&repo=<url>`.
  - **Strict `corhub` consistency:** The token at stand-up MUST be fine-grained, scoped **only** to `<owner>/nexus-<project-slug>`, with **Contents: Read and write** and an expiry (do **not** add Target Repos during stand-up — `corhub` adds Target Repos later via `/corhub-target-repo-setup`). Submitting via `/github-auth` writes only to `/workspace/.config/` (`gh auth login --with-token` + `corhub-github-auth --hookup` + `git ls-remote`), leaving `/workspace/corhub/` clean, `nexus/` untouched (`.gitkeep` only), and `.nexus-git/` absent so `corhub` Launch Checks L1–L8 and Initialization Step 1(b) pass on the first try with zero halt.
- **Step 0a — Confirm `<project-slug>`:** If `<project-slug>` is not yet known, ask the user for it first (lowercase letters, numbers, and hyphens).
- **Step 0b — Resolve `nexus-<project-slug>` Repo (Check GitHub Access First):**
  - If the user already provided the `nexus-<project-slug>` GitHub repository URL, export `NEXUS_GIT_REMOTE="<url>"` so it is persisted in `/tmp/cc-session-${SCL_ORG:-default}-${PROJECT_SLUG}.env` for Step 4.
  - Otherwise, check whether you have authenticated GitHub access in this environment (`gh auth status`, a connected GitHub MCP/tool, **or** `git credential fill` for `host=github.com` verified against `https://api.github.com/user` — never print tokens):
    - **If GitHub access IS available:** Ask the user: *"Should I create a new GitHub repository called `nexus-<project-slug>` (private, initialized with only `README.md` on `main`) under `<login>`, or please provide the repo URL?"* If they choose creation, confirm the GitHub owner/org (if ambiguous), create it via `gh repo create <owner>/nexus-<project-slug> --private --add-readme` (or GitHub REST API `POST /user/repos` / `POST /orgs/<org>/repos` with `{"name":"nexus-<project-slug>","private":true,"auto_init":true}`, no `.gitignore`, no licence), verify `default_branch` is `main` (required by `corhub`), export `NEXUS_GIT_REMOTE="<created-url>"`, and let the user know we will connect a fine-grained GitHub PAT scoped **only** to `<owner>/nexus-<project-slug>` (`Contents: Read and write`, with an expiry) during Step 5 as soon as the container comes online (before launching Claude Code). If creation fails with `403`, mention that the current GitHub token cannot create repositories and ask them to provide the repo URL.
    - **If GitHub access is NOT available:** Explicitly inform the user that you are **unable to create a repository because you don't have GitHub access**, and ask: *"Please provide the repo URL for `nexus-<project-slug>` (a new repo holding only `README.md` on `main`—tick 'Add a README file', leave `.gitignore` and licence at None—or an existing `corhub` project)."*
  - If the user tells you to start building while they create the repository manually, do **not** block provisioning—start provisioning immediately and remind them: *"While Railway builds `rw-<project-slug>` (60–120s), please create `nexus-<project-slug>` (tick 'Add a README file' only—no `.gitignore` or licence—since `corhub` refuses empty repos), share the URL, and prepare a fine-grained GitHub PAT scoped only to `<owner>/nexus-<project-slug>` (`Contents: Read and write`, with an expiry) so we can connect it in Step 5 before launching Claude Code."*

## 1. Verify Admin Pre-Flight & Railway Auth
Ensure the CLI path is active, load secrets (`SCL_*` from Google Secret Manager or shell env), and verify all admin secrets:

    export PATH="/workspace/.onboarding/bin:${HOME}/.local/bin:${PATH}"
    source ./scripts/load-env.sh
    ./scripts/cc-init.sh --mode bootstrap --skip-validate

## 2. Derive Token & Provision Cloudflare Tunnel + DNS
Set `PROJECT_SLUG` (lowercase alphanumeric + hyphens) and provision its tunnel and DNS CNAME (`<project-slug>.${SCL_CF_DOMAIN}`):

    export PROJECT_SLUG="<project-slug>"
    export WORKER_TOKEN="$(./scripts/derive-token.sh "${PROJECT_SLUG}")"
    export CF_TUNNEL_TOKEN="$(./scripts/provision-cf-tunnel.sh "${PROJECT_SLUG}")"

## 3. Create Standalone Railway Project (`rw-<project-slug>`) From Temp Staging
Always stage `templates/railway-worker/` in a temporary directory so the orchestrator git worktree stays clean:

    STAGE_DIR="$(mktemp -d)"
    cp -R templates/railway-worker/. "${STAGE_DIR}/"
    pushd "${STAGE_DIR}" >/dev/null

    export RAILWAY_API_TOKEN="${SCL_RAILWAY_API_TOKEN}"
    # If your Railway account has multiple workspaces, pass --workspace "<workspace-id-or-name>"
    railway init --name "rw-${PROJECT_SLUG}"
    railway add --service "worker" --variables "PROJECT_SLUG=${PROJECT_SLUG}" --json
    railway service link "worker" 2>/dev/null || railway service "worker"
    railway volume add --mount-path /workspace --json

    railway variable set --skip-deploys \
      "PROJECT_SLUG=${PROJECT_SLUG}" \
      "CF_DOMAIN=${SCL_CF_DOMAIN:-}" \
      "MCP_BEARER_TOKEN=${WORKER_TOKEN}" \
      "CF_TUNNEL_TOKEN=${CF_TUNNEL_TOKEN}" \
      "ROSTER_NAME=${SCL_ORG:-}" \
      "ORG_NAME=${SCL_ORG:-}" \
      "GCP_PROJECT_ID=${SCL_GCP_PROJECT:-}" \
      "SUPER_RUNTIME_REPO=${SCL_SUPER_RUNTIME_REPO:-${SCL_ORG:+${SCL_ORG}/cc-super}}" >/dev/null
    # Default auth is persistent interactive OAuth in CLAUDE_CONFIG_DIR=/workspace/.config/claude (enables Remote Control).
    # Only if the user explicitly requests headless-only mode (disables Remote Control), also pass:
    #   "CLAUDE_CODE_OAUTH_TOKEN=${SCL_CLAUDE_CODE_OAUTH_TOKEN}"

    railway up --detach
    popd >/dev/null
    rm -rf "${STAGE_DIR}"

*Security Rule:* Never run `railway domain`. All ingress flows exclusively through the Cloudflare Tunnel.

## 4. Poll `/health`, Save Session Context, & Transition to Operate Skill
Wait for Railway to finish building and starting the worker container (typically 60-120 seconds):

    CLEAN_DOMAIN=$(printf '%s' "${SCL_CF_DOMAIN}" | tr -d '\r\n ' | sed -E 's/^\*\.//')
    WORKER_HOST="${PROJECT_SLUG}.${CLEAN_DOMAIN}"
    WORKER_URL="https://${WORKER_HOST}"
    for i in $(seq 1 30); do
      if curl -fsSL "${WORKER_URL}/health" \
        -H "CF-Access-Client-Id: ${SCL_CF_ACCESS_CLIENT_ID}" \
        -H "CF-Access-Client-Secret: ${SCL_CF_ACCESS_CLIENT_SECRET}" 2>/dev/null | grep -q '"ok":true'; then
        echo "Worker ${PROJECT_SLUG} is ONLINE at ${WORKER_URL}"
        break
      fi
      echo "Waiting for ${WORKER_URL}/health (attempt ${i}/30)..."
      sleep 5
    done

    cat <<EOF2 > "/tmp/cc-session-${SCL_ORG:-default}-${PROJECT_SLUG}.env"
    export SCL_ORG="${SCL_ORG:-}"
    export PROJECT_SLUG="${PROJECT_SLUG}"
    export WORKER_HOST="${WORKER_HOST}"
    export WORKER_URL="${WORKER_URL}"
    export WORKER_TOKEN="${WORKER_TOKEN}"
    export NEXUS_GIT_REMOTE="${NEXUS_GIT_REMOTE:-}"
    EOF2

## 5. Pre-Launch Credentials Stand-Up (Before First Run of Claude Code)
Complete both credentials steps **before** launching `claude` so `corhub` Initialization Step 1(b) passes cleanly on the first run with zero halt:

1. **Grant `<project-slug>` Primary GitHub Access to `<owner>/nexus-<project-slug>`:**
   Check whether primary GitHub auth is already connected on the worker:

       curl -fsSL "${WORKER_URL}/github-auth/status" \
         -H "CF-Access-Client-Id: ${SCL_CF_ACCESS_CLIENT_ID}" \
         -H "CF-Access-Client-Secret: ${SCL_CF_ACCESS_CLIENT_SECRET}" \
         -H "Authorization: Bearer ${WORKER_TOKEN}"

   If `"connected": true` (`ghLoggedIn` + `gitHookedUp`), skip to item 2. Otherwise, guide the user (filling in real `<owner>`, `<project-slug>`, and `${WORKER_HOST}`):
   - **Create a Fine-Grained GitHub Token scoped ONLY to `<owner>/nexus-<project-slug>`** *(per `corhub`'s Credentials rule, do not mention or add Target Repos yet—Target Repos are added after initialization via `/corhub-target-repo-setup`)*:
     - Open https://github.com/settings/personal-access-tokens/new
     - **Token name:** `corhub-nexus-<project-slug>`
     - **Resource owner:** `<owner>`
     - **Expiration:** Pick an expiry (e.g. 90 days)
     - **Repository access:** **Only select repositories** → **`<owner>/nexus-<project-slug>`**
     - **Repository permissions:** **Contents** → **Read and write** *(Metadata: Read-only is auto-selected)*
     - Generate & copy the token *(never paste it into chat)*.
   - **Submit it on the worker's pre-filled repo-access page:**
     - Open **`https://${WORKER_HOST}/github-auth?mode=primary&purpose=nexus&repo=https://github.com/<owner>/nexus-<project-slug>`**
     - Confirm **Worker: `<project-slug>`** and **Repo: `<owner>/nexus-<project-slug>`**, paste the token, and click **Grant `<project-slug>` access to `<owner>/nexus-<project-slug>`**.
     - Wait for the green banner confirming **`Worker '<project-slug>' now has verified access to <owner>/nexus-<project-slug>`**, then reply **`done`**.
   - Re-run `GET ${WORKER_URL}/github-auth/status` after they say `done` to confirm `"connected": true` before proceeding. *(This writes only to `/workspace/.config/`—`/workspace/corhub/`, `nexus/`, and `.nexus-git/` remain untouched and 100% consistent with `corhub` Launch Checks L1–L8.)*

2. **Claude Billing / Auth Mode (Default: Persistent Interactive OAuth):**
   - **Default (`interactive` — Remote Control Ready):** Check via `/files` MCP whether `/workspace/.config/claude/.credentials.json` exists. If not, guide the user to open **`https://${WORKER_HOST}/terminal`**, run `claude auth login` → choose **claude.ai** subscription → complete the OAuth login, then reply **`done`**.
   - **Pay-as-you-go API / OpenRouter (`anthropic-api` or `openrouter`):** If the user wants metered API billing (e.g., for recurring/automated crews), skip `claude auth login` and run `./scripts/crew-billing.sh set "${PROJECT_SLUG}" openrouter` (or `anthropic-api`, optionally `--model <id>`). This pulls `SCL_OPENROUTER_API_KEY` / `SCL_ANTHROPIC_API_KEY` from GSM, sets the Railway env vars cleanly, parks any `.credentials.json` on `/workspace`, disables `--remote-control`, and verifies the live billing badge on Dispatch.

3. **Scaffold Crew Super Docs (when `SCL_SUPER_DOCS_REPO` is configured):**
   If the roster has a `super-docs` repo configured in GSM (`SCL_SUPER_DOCS_REPO`), scaffold starter stubs (`northstar.md`, `manifesto.md`, `BRIEF.md`, `PLAYBOOK_local.md`, `HANDOFF.md`, `DECISIONS.md`, `notes/`) so ephemeral Super shifts can pick up this crew immediately:

       if [ -n "${SCL_SUPER_DOCS_REPO:-${SCL_CHAUF_DOCS_REPO:-${SCL_ORCA_DOCS_REPO:-}}}" ]; then
         ./scripts/super-docs.sh scaffold "${PROJECT_SLUG}"
       fi

Once both GitHub repo access (`"connected": true`) and Claude Code login are verified, immediately follow `.agents/skills/cc-super-drive/SKILL.md` for `<project-slug>` to run the Directive 2 report check and launch `cd /workspace/corhub/nexus && claude`.
