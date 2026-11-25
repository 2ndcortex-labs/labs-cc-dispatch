# CCE Railway Multi-Project Orchestrator

Control plane for provisioning and operating isolated **Claude Code** worker environments on **Railway** from **Antigravity / Gemini CLI** (with Google Cloud Secret Manager) or **Codex Cloud**.

In this architecture, **1 Chat Session = 1 Target Railway Project (`<project-slug>`)**. Every worker runs in its own standalone Railway project (`rw-<project-slug>`) with a dedicated persistent `/workspace` volume, zero public Railway ports, and an outbound **Cloudflare Tunnel** (`https://<project-slug>.<SCL_CF_DOMAIN>`) secured by **Cloudflare Zero Trust Access** and an internal HMAC-SHA256 Bearer token reverse proxy (`gateway.mjs`).

---

## 1. Per-Chat Operational Workflows (Daily Usage)

Every new chat session loads `.agents/skills/cc-orchestrator-orchestrate-claude/SKILL.md`, which immediately prompts you to choose between **Operate (1)**, **Bootstrap (2)**, or **Fleet Discovery (3)** (or jumps straight to your choice if you already named a `<project-slug>`).

Open a new chat in Codex Cloud and tell the agent which `<project-slug>` you want to work on. `AGENTS.md` automatically routes the chat to the right operational workflow:

### A. Operate an Existing Project (`operate <project-slug>`)
When you name an existing `<project-slug>` (e.g., *"Attach to billing-api and run the test suite"* or *"operate billing-api"*):
1. The agent derives the project's deterministic bearer token (`./scripts/derive-token.sh <project-slug>`).
2. It verifies container and tunnel health at `https://<project-slug>.<SCL_CF_DOMAIN>/health`.
3. It executes all shell, git, Claude Code, and file tasks remotely inside that Railway container's `/workspace` volume via its authenticated `/tmux` and `/files` MCP endpoints.

### B. Bootstrap a New Isolated Project (`bootstrap <project-slug>`)
When you ask to create a new worker (e.g., *"bootstrap auth-service"*):
1. **Token Derivation:** Derives a unique HMAC-SHA256 bearer token for `<project-slug>`.
2. **Cloudflare Tunnel & DNS:** Runs `./scripts/provision-cf-tunnel.sh <project-slug>` to create tunnel `rw-<project-slug>`, route ingress to `http://127.0.0.1:8080`, and create the proxied DNS CNAME `<project-slug>.<SCL_CF_DOMAIN>`.
3. **Isolated Railway Project:** Stages `templates/railway-worker/` in a temporary directory, creates standalone Railway project `rw-<project-slug>`, attaches a persistent volume at `/workspace`, injects secrets, and deploys via `railway up --detach`.
4. **Auto-Attach:** Polls `https://<project-slug>.<SCL_CF_DOMAIN>/health` until online, then automatically transitions the chat into **Operate** mode.

### C. Fleet Discovery
If you start a chat without naming a project (e.g., *"What projects are running?"*), the agent queries active `rw-*` Cloudflare Tunnels and Railway projects, reports their health status, and asks which `<project-slug>` to attach to.

---

## 2. Worker Container Architecture (`templates/railway-worker/`)

Each `<project-slug>` worker container runs `entrypoint.sh`, which launches four internal processes behind `cloudflared`:

| Public Tunnel Path | Internal Target | Service | Authentication Required |
| :--- | :--- | :--- | :--- |
| `https://<slug>.<SCL_CF_DOMAIN>/health` | `127.0.0.1:8080` | `gateway.mjs` health check (`{"ok":true,"status":"ok"}`) | Cloudflare Access Service Token |
| `https://<slug>.<SCL_CF_DOMAIN>/claude-state` | `127.0.0.1:8080` | `gateway.mjs` event-driven state & long-poll (`/claude-state/wait`) fed by user-level Claude Code hooks | CF Access + `Authorization: Bearer <PROJECT_TOKEN>` |
| `https://<slug>.<SCL_CF_DOMAIN>/tmux` | `127.0.0.1:8001` | Supergateway + `tmux-mcp` (`claude-work` session) | CF Access + `Authorization: Bearer <PROJECT_TOKEN>` |
| `https://<slug>.<SCL_CF_DOMAIN>/files` | `127.0.0.1:8002` | Supergateway + `@modelcontextprotocol/server-filesystem` (`/workspace`) | CF Access + `Authorization: Bearer <PROJECT_TOKEN>` |
| `https://<slug>.<SCL_CF_DOMAIN>/terminal` | `127.0.0.1:7681` | `ttyd` live browser terminal (`claude-work` session, tab titled `<slug>`) | CF Access (`Cf-Access-Jwt-Assertion`) or Bearer Token |
| `https://<slug>.<SCL_CF_DOMAIN>/control` | `127.0.0.1:8080` | `gateway.mjs` mobile/browser AG orchestration Pause/Resume toggle + live status (`/orchestration/status`, `/pause`, `/resume`) | CF Access (`Cf-Access-Jwt-Assertion`) or Bearer Token |
| `https://<slug>.<SCL_CF_DOMAIN>/github-auth` | `127.0.0.1:8080` | `gateway.mjs` password-masked worker-to-repo Fine-Grained PAT form (`GET`/`POST`, `/github-auth/status`, supports `?mode=primary\|owner&purpose=nexus\|target\|reference&repo=<url>`) | CF Access (`Cf-Access-Jwt-Assertion`) or Bearer Token |
| `https://cc-orchestrations.<SCL_CF_DOMAIN>` | Cloudflare Worker | Mission Control Fleet Dashboard (`templates/fleet-dashboard/worker.mjs`) auto-discovering all `rw-*` workers with live dual clocks, `PreToolUse` activity, model/effort, token & context meter, 24h/48h/7d turns, icon-tagged back-and-forth ticker, Pause/Resume, and inline Operator Feedback replies (`scripts/request-feedback.sh`) | CF Access (`Cf-Access-Jwt-Assertion`) |

*Note: `railway domain` is never used. The container has no public Railway URL; all traffic enters exclusively through the Cloudflare Tunnel.*

### Worker First-Boot Setup & GitHub Auth (`corhub` Alignment)
- On first boot of an empty `/workspace` volume, `entrypoint.sh` clones `2ndcortex-labs/corhub` to `/workspace/corhub`, copies `skeleton/beacon/CLAUDE.md` to `/workspace/CLAUDE.md`, copies `skeleton/settings/settings.local.json` to `/workspace/corhub/.claude/settings.local.json`, and writes a 7-check verification report to `/workspace/.corhub-instance-report.txt`.
- **Persistent Interactive Claude Code Auth, Remote Control, & Restart `--resume` (Default):** The worker image sets `CLAUDE_CONFIG_DIR=/workspace/.config/claude` on the persistent `/workspace` volume, writes observational hooks + `"remoteControlAtStartup": true` to `/workspace/.config/claude/settings.json`, and records `lastSessionId` in `/workspace/.config/claude/last-session.json` (exposed on `GET /claude-state`, `/orchestration/status`, and `/control`). New workers do **not** inject `CLAUDE_CODE_OAUTH_TOKEN` by default; instead, the human runs `claude auth login` once in `/terminal`. Running `cc-launch` automatically enables `--remote-control` (opt out via `--no-rc`) and resumes `claude --remote-control --resume <lastSessionId>` from `/workspace/corhub/nexus` after any restart or `corhub` restart-only stop (or starts fresh with `cc-launch --fresh`). Setting `CLAUDE_CODE_OAUTH_TOKEN` remains supported as an opt-in headless-only fallback (which automatically disables Remote Control).
- **Human Barge-In Protection (Auto-Barge + `/cc-orchestration-barge` + `/control`):** Whenever a human sends a prompt directly via Remote Control or `/terminal` (no matching single-use AG prompt ticket), `claude-hook.mjs` automatically suspends AG orchestration (`orchestration-lock.json`), inserts a one-time suspension notice into chat, and `gateway.mjs` hard-blocks mutating `/tmux` writes with `423 Locked` (while still permitting read-only inspection) until the user sends `/cc-orchestration-resume` or clicks Resume on `/control`.
- **Per-Project / Per-Owner GitHub Auth (Pre-Launch Stand-Up):** The worker image includes `gh` (GitHub CLI) and persists `XDG_CONFIG_HOME=/workspace/.config` and `GIT_CONFIG_GLOBAL=/workspace/.config/git/config` on the `/workspace` volume. No shared GitHub PAT is stored in Codex Cloud or injected via `railway variables`; instead, during stand-up **prior to the first run of Claude Code**, the human Operator grants each worker scoped access to `<owner>/nexus-<slug>` (`Contents: Read and write`, with an expiry) via `/github-auth` (verified via `GET /github-auth/status` and `git ls-remote`). Because this writes only to `/workspace/.config/`, `/workspace/corhub/` stays clean and `corhub` Initialization Step 1(b) passes cleanly on the first run with zero halt. (`/workspace/corhub/bin/corhub-github-auth` in `/terminal` remains available as a CLI fallback.)

---

## 3. Environment Setup & Secrets (Antigravity / Gemini CLI or Codex Cloud)

All scripts automatically source `scripts/load-env.sh`, which resolves `SCL_*` variables in precedence order:
1. **Existing shell environment variables** (Codex Cloud vaults, CI, or manual exports — always wins)
2. **Google Cloud Secret Manager** (when `SCL_GCP_PROJECT` is set or `SCL_USE_GSM=1`)
3. **Optional local private `.env`** (`SCL_ENV_FILE` or `~/.config/cce-orchestrator/.env`, `chmod 600`)

### Option A: Antigravity / Gemini CLI + Google Cloud Secret Manager (Recommended)

Antigravity natively discovers `AGENTS.md` and `.agents/skills/*/SKILL.md` in this repository.

1. **Authenticate `gcloud` and set your GCP project:**
   ```bash
   gcloud auth login
   export SCL_GCP_PROJECT="<your-gcp-project-id>"   # add to ~/.zshrc or ~/.bashrc
   gcloud services enable secretmanager.googleapis.com --project="${SCL_GCP_PROJECT}"
   ```
2. **Create two grouped dotenv secrets in Secret Manager** (fast single-call fetch, clean IAM split between operators and admins):
   - `cce-orchestrator-shared` *(grant `roles/secretmanager.secretAccessor` to all operators)*:
     ```dotenv
     SCL_CF_DOMAIN=mytunnels.fyi
     SCL_CF_ACCESS_CLIENT_ID=...
     SCL_CF_ACCESS_CLIENT_SECRET=...
     ```
   - `cce-orchestrator-admin` *(grant `roles/secretmanager.secretAccessor` to admins only)*:
     ```dotenv
     SCL_RAILWAY_API_TOKEN=...
     SCL_CF_API_TOKEN=...
     SCL_CF_ACCOUNT_ID=...
     SCL_CF_ZONE_ID=...
     SCL_MCP_BASE_SECRET=...
     # Optional headless-only fallback (omit to use default persistent interactive login + Remote Control):
     # SCL_CLAUDE_CODE_OAUTH_TOKEN=...
     ```
   - *(Optional, for operate-only teammates)* `cce-orchestrator-operator` holding `SCL_MCP_BEARER_TOKEN=<derived-token>`.
   ```bash
   gcloud secrets create cce-orchestrator-shared --project="${SCL_GCP_PROJECT}" --data-file=-
   gcloud secrets create cce-orchestrator-admin  --project="${SCL_GCP_PROJECT}" --data-file=-
   ```
3. **Run idempotent setup** (installs Railway CLI for macOS or Linux outside the git checkout, validates scripts, and verifies Secret Manager variables):
   ```bash
   ./scripts/cce-init.sh
   ```
4. **(Optional) Register a worker's `/tmux` and `/files` as native MCP servers** (zero secrets stored in `mcp_config.json`):
   ```bash
   ./scripts/mcp-config.sh <project-slug> --write
   # Or with multi-org profiles:
   ./scripts/mcp-config.sh --org <org> <project-slug> --write
   ```

### Multi-Organization Setup (Separate Secret Manager per Organization)

To manage multiple organizations from the same machine (each with its own GCP Secret Manager project, optional separate `gcloud` login, Railway workspace, and Cloudflare domain), start a fresh Antigravity session and run the **`cc-orchestrator-org-setup` skill** (`.agents/skills/cc-orchestrator-org-setup/SKILL.md`) — or **`cc-orchestrator-gcp-project-setup`** (`.agents/skills/cc-orchestrator-gcp-project-setup/SKILL.md`) first if you need to create a GCP project with billing enabled — or run the interactive setup wizard directly in your local terminal (outside AI chat):

```bash
./scripts/org-setup-gsm.sh <org-name>
```

The wizard creates an isolated `gcloud` named configuration, opens browser sign-in, enables Secret Manager on the selected GCP project, prompts for secrets with hidden input (`stty -echo`, auto-generating `SCL_MCP_BASE_SECRET` on Enter), uploads both secrets straight to Secret Manager without writing them to disk, saves the non-secret org profile, and runs a pre-flight verification check.

To manage profiles manually without the wizard:

```bash
# Example: two organizations with separate GCP projects & gcloud logins
./scripts/org-profile.sh init 2ndcortex --gcp-project 2ndcortex-orchestrator --gcloud-config cce-2ndcortex
./scripts/org-profile.sh init acme      --gcp-project acme-orchestrator      --gcloud-config cce-acme

./scripts/org-profile.sh list
```

- Profiles live at `~/.config/cce-orchestrator/orgs/<org>.env` (`chmod 600`) and store **only routing metadata** (`SCL_SECRET_PROVIDER`, `SCL_GCP_PROJECT`, `CLOUDSDK_ACTIVE_CONFIG_NAME`, secret names)—never secrets.
- Select an org per session (`export SCL_ORG=acme`) or per command (`./scripts/cce-init.sh --org acme --mode bootstrap`, `./scripts/mcp-call.sh --org acme ...`, `./scripts/mcp-config.sh --org acme ... --write`).
- Session files (`/tmp/cce-session-<org>-<slug>.env`) and MCP server names (`rw-<org>-<slug>-tmux`, `rw-<org>-<slug>-files`) are namespaced by org so identical project slugs across organizations never collide.
- Organizations share no secrets, accounts, containers, or project data; each worker container simply installs the standard read-only `2ndcortex-labs/corhub` template onto its own private `/workspace` volume.

### Option B: One-Time Codex Cloud Environment Setup

When a Codex Cloud container boots (or when the Setup Agent initializes the environment), it runs a single idempotent command:

    ./scripts/cce-init.sh

What `./scripts/cce-init.sh` does automatically during environment setup:
- Verifies the native Node.js runtime (`>=22` required; Node 22 and Node 24 are natively supported without extra `npm` runtime installs).
- Installs the pinned `@railway/cli` (`v5.75.0`) binary outside the git checkout (`~/.local/bin` or `/workspace/.onboarding/bin`) and persists `PATH` in `~/.bashrc`, `~/.profile`, and (on macOS) `~/.zshrc` so the git worktree remains 100% clean.
- Runs `./scripts/validate.sh` to verify executable script permissions (`100755`), Bash/Node syntax, `gateway.mjs` HTTP/WebSocket auth routing smoke tests, deterministic token derivation, `load-env.sh`, and `mcp-config.sh`.
- Checks Shared Cloud Environment, Google Secret Manager, or Personal Vault readiness.

*Single source of truth (use Google Secret Manager inside Codex Cloud too, without installing `gcloud`):*
1. Create a read-only GCP Service Account with `roles/secretmanager.secretAccessor` on `cce-orchestrator-shared` (and `cce-orchestrator-admin` for admins).
2. Base64-encode its JSON key (`base64 < sa-key.json | tr -d '\n'`) and save it as `SCL_GCP_SA_KEY_B64` (an **Environment variable**, not Network secret) in Codex Personal Vault (or use `SCL_GCP_SA_KEY_JSON`).
3. Add `oauth2.googleapis.com, secretmanager.googleapis.com` to `ALLOWLIST_PROXY`. `scripts/load-env.sh` automatically invokes `scripts/gsm-fetch.mjs` (zero-dependency Node.js REST fetcher) to load all `SCL_*` variables from the exact same Secret Manager secrets used by Antigravity / Gemini CLI.

### Required Codex Cloud Variables

#### A. Shared Cloud Environment (`Settings > Codex Cloud > Environments`)
| Variable | Type | Value / Notes |
| :--- | :--- | :--- |
| `SCL_CF_DOMAIN` | `Environment variable` | Bare Cloudflare domain (e.g., `mytunnels.fyi`, no `*.` prefix) where private worker/tunnel subdomains are routed (`<worker>.mytunnels.fyi`); must be an active zone protected by a wildcard Cloudflare Access self-hosted app (`*.<domain>`) |
| `SCL_CF_ACCESS_CLIENT_ID` | `Environment variable` | Cloudflare Zero Trust Service Token Client ID (ends in `.access`), included in a **Service Auth (`non_identity`)** policy on `*.<SCL_CF_DOMAIN>` (`Allow` alone is not sufficient) |
| `SCL_CF_ACCESS_CLIENT_SECRET` | `Network secret` *(or `Environment variable`)* | Matching Service Token Client Secret (prefixed `cfast_`; distinct from a Cloudflare API token; Allowed domains: `*.mytunnels.fyi`) |
| `ALLOWLIST_PROXY` | `Network secret` | Set value to `1`. Allowed domains: `api.cloudflare.com, backboard.railway.com, *.railway.com, *.railway.app, *.mytunnels.fyi` |

#### B. Admin Personal Vault (`Settings > Codex Cloud > Personal vault`)
Must be saved as **`Environment variables`** (never `Network secrets`, which inject `CODEX_NET_SECRET_...` proxy placeholders that break CLI tools):
- `SCL_RAILWAY_API_TOKEN` — Railway Account/Workspace API token
- `SCL_CF_API_TOKEN` — Scoped Cloudflare API Token (User or Account-owned) with two policies: (1) Account → **Cloudflare One Connectors: Write** (or **Cloudflare One Connector: cloudflared: Write** / **Cloudflare Tunnel: Edit** — not `Argo Tunnel (Legacy)`); (2) Specified Domains (`SCL_CF_DOMAIN`) → **DNS & Zones → DNS: Edit** (not `Zone DNS Settings` or `Account DNS Settings`)
- `SCL_CF_ACCOUNT_ID` — 32-character Cloudflare Account ID (`dash.cloudflare.com/<account_id>` or domain Overview page)
- `SCL_CF_ZONE_ID` — 32-character Cloudflare Zone ID for `SCL_CF_DOMAIN` (domain Overview page under **API**)
- `SCL_MCP_BASE_SECRET` — Master HMAC secret (`openssl rand -hex 32`)
- `SCL_CLAUDE_CODE_OAUTH_TOKEN` — *(Optional headless-only fallback)* Headless Claude Code token (`claude setup-token`; omit to use default persistent interactive `claude auth login` with Remote Control)

#### C. Teammate / Operator Personal Vault (Operate-Only Users)
- `SCL_MCP_BEARER_TOKEN` — Project-specific token generated by an admin via `./scripts/derive-token.sh <project-slug>`

---

## 4. Repository Structure & CLI Reference

- `AGENTS.md` — Dual-context directives for Antigravity / Gemini CLI and Codex Cloud.
- `scripts/load-env.sh` — Safe shared secret loader (shell env -> optional org profile -> Google Cloud Secret Manager via `gsm-fetch.mjs` REST or `gcloud` -> optional local `.env`).
- `scripts/org-profile.sh <list|show|path|init>` — Manages non-secret multi-org routing profiles under `~/.config/cce-orchestrator/orgs/<org>.env`.
- `scripts/org-setup-gsm.sh [org] [gcp-project]` — Interactive local terminal wizard that sets up an org's `gcloud` config, Secret Manager secrets (hidden input, zero disk writes), org profile, and verification.
- `scripts/gsm-fetch.mjs` — Zero-dependency Node.js REST fetcher for Google Cloud Secret Manager (lets Codex Cloud or minimal containers share Secret Manager without installing `gcloud`).
- `scripts/cce-init.sh` — Idempotent environment setup, cross-platform (macOS + Linux) Railway CLI installer trigger, validator runner, and secret pre-flight checker (`--mode setup|check|operate|bootstrap`).
- `scripts/install-railway-cli.sh` — Installs pinned Railway CLI (`v5.75.0`) for macOS (`apple-darwin`) or Linux (`linux-musl`) outside the git checkout.
- `scripts/derive-token.sh <project-slug>` — Derives the deterministic HMAC-SHA256 bearer token for `<project-slug>`.
- `scripts/provision-cf-tunnel.sh <project-slug>` — Idempotently creates/updates Cloudflare Tunnel `rw-<project-slug>` and DNS CNAME `<project-slug>.<SCL_CF_DOMAIN>`.
- `scripts/mcp-call.sh <project-slug> <tmux|files> <method> [json]` — Single-shot MCP JSON-RPC client over SSE.
- `scripts/mcp-bridge.sh <project-slug> <tmux|files>` — Zero-secret Stdio-to-SSE bridge for Antigravity / Gemini CLI native MCP (`mcp_config.json`).
- `scripts/mcp-config.sh <project-slug> [--write]` — Prints or merges zero-secret `mcpServers` entries into `~/.gemini/config/mcp_config.json`.
- `scripts/wait-for-claude.sh [--org <org>] <project-slug> [--state | --after-seq <N> --max-wait <sec>]` — Event-driven long-poll waiter that wakes up the instant Claude Code finishes a turn (`idle`) or pauses for permission/input (`waiting_permission` / `waiting_input`).
- `scripts/send-and-wait.sh [--org <org>] <project-slug> "<prompt>" [--max-wait <sec>]` — Single-step helper that captures `seq`, sends a prompt to Claude Code in `rawMode` via `/tmux` MCP, and long-polls `/claude-state/wait` until Claude replies (cuts 3 agent turns to 1).
- `scripts/validate.sh` — Offline CI and local smoke test suite for scripts, env loader, MCP config generator, and `gateway.mjs`.
- `templates/railway-worker/` — Dockerfile, `gateway.mjs`, and `entrypoint.sh` deployed to each isolated Railway worker project.
