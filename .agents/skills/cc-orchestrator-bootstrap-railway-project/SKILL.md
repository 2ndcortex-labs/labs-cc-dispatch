---
name: cc-orchestrator-bootstrap-railway-project
description: Provision a brand-new isolated Railway project (rw-<project-slug>), persistent /workspace volume, and Cloudflare Tunnel, deploy templates/railway-worker, and attach.
---

# Skill: Bootstrap Isolated Railway Project (`<project-slug>`)

## 0. Directive 2 Pre-Note: `<project-slug>`, `nexus-<project-slug>` GitHub Repo, & Per-Owner Auth
Per `corhub` (`README.md` / `CLAUDE.md`), the Claude Code session launched inside `/workspace/corhub/nexus` runs its 8 launch checks on the first message and asks for the project's GitHub repository URL (`nexus-<project-slug>`):
- **Repository Requirements (Enforced by `corhub`):**
  - The repository name **must begin with `nexus-`** (e.g., `nexus-<project-slug>`).
  - For a **new project**: default branch `main` holding **only `README.md`** (tick *"Add a README file"*, leave `.gitignore` and licence at None). **An empty repository is refused.**
  - For an **existing project**: default branch `main` already holding `CLAUDE.md`, `.gitignore`, `roadwork/`, and `docs/`.
- **Persistent Interactive Claude Auth (Default — Remote Control Ready):** Do **not** inject `CLAUDE_CODE_OAUTH_TOKEN` into `railway variable set` by default. Every worker persists `CLAUDE_CONFIG_DIR=/workspace/.config/claude` on its `/workspace` volume; the human signs in once via `claude auth login` in `/terminal`, which survives redeploys and enables `/remote-control` (Claude web/mobile app). *(Only set `CLAUDE_CODE_OAUTH_TOKEN=${SCL_CLAUDE_CODE_OAUTH_TOKEN}` if the user explicitly asks for headless-only mode, which disables Remote Control.)*
- **Interactive GitHub Auth (No Shared PAT in Codex Cloud):** Do not inject a GitHub PAT into `railway variable set`. Inside the worker container, `gh` is pre-installed and credentials persist on `/workspace/.config`; the human submits their fine-grained PAT securely via the password-masked web page at `https://<project-slug>.${SCL_CF_DOMAIN}/github-auth` (or via `/workspace/corhub/bin/corhub-github-auth` in `/terminal`) when prompted.
- **Step 0a — Confirm `<project-slug>`:** If `<project-slug>` is not yet known, ask the user for it first (lowercase letters, numbers, and hyphens).
- **Step 0b — Resolve `nexus-<project-slug>` Repo (Check GitHub Access First):**
  - If the user already provided the `nexus-<project-slug>` GitHub repository URL, export `NEXUS_GIT_REMOTE="<url>"` so it is persisted in `/tmp/cce-session-${SCL_ORG:-default}-${PROJECT_SLUG}.env` for Step 4.
  - Otherwise, check whether you have authenticated GitHub access in this environment (`gh auth status`, a connected GitHub MCP/tool, **or** `git credential fill` for `host=github.com` verified against `https://api.github.com/user` — never print tokens):
    - **If GitHub access IS available:** Ask the user: *"Should I create a new GitHub repository called `nexus-<project-slug>` (private, initialized with only `README.md` on `main`) under `<login>`, or please provide the repo URL?"* If they choose creation, confirm the GitHub owner/org (if ambiguous), create it via `gh repo create <owner>/nexus-<project-slug> --private --add-readme` (or GitHub REST API `POST /user/repos` / `POST /orgs/<org>/repos` with `{"name":"nexus-<project-slug>","private":true,"auto_init":true}`, no `.gitignore`, no licence), verify `default_branch` is `main` (required by `corhub`), export `NEXUS_GIT_REMOTE="<created-url>"`, and remind the user they will still need a fine-grained GitHub PAT scoped to `nexus-<project-slug>` (`Contents: Read and write`) to submit on `https://<project-slug>.${SCL_CF_DOMAIN}/github-auth` when `corhub` prompts. If creation fails with `403`, mention that the current GitHub token cannot create repositories and ask them to provide the repo URL.
    - **If GitHub access is NOT available:** Explicitly inform the user that you are **unable to create a repository because you don't have GitHub access**, and ask: *"Please provide the repo URL for `nexus-<project-slug>` (a new repo holding only `README.md` on `main`—tick 'Add a README file', leave `.gitignore` and licence at None—or an existing `corhub` project)."*
  - If the user tells you to start building while they create the repository manually, do **not** block provisioning—start provisioning immediately and remind them: *"While Railway builds `rw-<project-slug>` (60–120s), please create `nexus-<project-slug>` (tick 'Add a README file' only—no `.gitignore` or licence—since `corhub` refuses empty repos), share the URL, and prepare a fine-grained GitHub PAT scoped to that repository (Contents: Read and write)."*

## 1. Verify Admin Pre-Flight & Railway Auth
Ensure the CLI path is active, load secrets (`SCL_*` from Google Secret Manager or shell env), and verify all admin secrets:

    export PATH="/workspace/.onboarding/bin:${HOME}/.local/bin:${PATH}"
    source ./scripts/load-env.sh
    ./scripts/cce-init.sh --mode bootstrap --skip-validate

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
      "MCP_BEARER_TOKEN=${WORKER_TOKEN}" \
      "CF_TUNNEL_TOKEN=${CF_TUNNEL_TOKEN}" >/dev/null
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

    cat <<EOF2 > "/tmp/cce-session-${SCL_ORG:-default}-${PROJECT_SLUG}.env"
    export SCL_ORG="${SCL_ORG:-}"
    export PROJECT_SLUG="${PROJECT_SLUG}"
    export WORKER_HOST="${WORKER_HOST}"
    export WORKER_URL="${WORKER_URL}"
    export WORKER_TOKEN="${WORKER_TOKEN}"
    export NEXUS_GIT_REMOTE="${NEXUS_GIT_REMOTE:-}"
    EOF2

Once `/health` returns `{"ok":true}`, immediately follow `.agents/skills/cc-orchestrator-operate-claude-worker/SKILL.md` for `<project-slug>`.
