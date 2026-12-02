---
name: cc-dispatch
description: Interactive Dispatch entry-point router for CC Railway Claude Code rosters. Immediately prompts the user to choose between Leading an existing crew, Bootstrapping a new isolated crew, or running Roster Discovery, then routes to the selected workflow.
---

# Skill: CC Dispatch (`cc-dispatch`)

## Immediate Action on Invocation

First check if multiple roster profiles are configured (`./scripts/org-profile.sh list`).
- If **no roster profiles** exist and `SCL_*` variables are not already set in the environment (or if the user asks to onboard a new roster), read and follow **`.agents/skills/cc-dispatch-org-setup/SKILL.md`**.
- If **multiple roster profiles** exist and `SCL_ORG` is not already set (or named in the user's message), ask the user **which roster** they are working in alongside the 3 workflow options below (and `export SCL_ORG="<roster>"` once chosen).
- If **1 roster profile** exists, `scripts/load-env.sh` auto-selects it automatically.

When this skill is invoked (or when a session starts without an explicit `<project-slug>` command), **immediately ask the user which of the 3 operational workflows they want to run**:

> **How would you like to proceed in this session?**
> 1. **Lead an Existing Crew (`lead <crew-slug>`)** — Assign this Super shift to an existing isolated Railway Claude Code crew (`cc-<crew-slug>` / `rw-<crew-slug>`) and interactively lead Claude Code, shell, or file tasks over its Cloudflare Tunnel. *(Use 1 separate chat thread per crew.)*
> 2. **Bootstrap a New Isolated Crew (`bootstrap <crew-slug>`)** — Provision a new Cloudflare Tunnel (`cc-<crew-slug>`), DNS CNAMEs, and standalone Railway crew (`Roadwork` or `Utility`) with its own persistent `/workspace` volume, then assign this shift to it. *(Roadwork crews require a `nexus-<crew-slug>` GitHub repository for first-run initialization.)*
> 3. **Roster Discovery (`list`)** — *(Dispatch view)* Query CC Dispatch (`./scripts/roster-discover.sh`) to list all active `cc-<crew-slug>` / `rw-<crew-slug>` crews in this roster and check their live status and queued orders.
>
> *(Need to set up or rotate a roster's Dispatch environment & Secret Manager? Run **`cc-dispatch-org-setup`**.)*
>
> *Reply with **1**, **2**, or **3** (plus `<crew-slug>` if choosing **1** or **2**).*

*(If the user already provided their choice or `<project-slug>` in the same message that triggered this skill, skip the prompt and proceed directly to the matching option below.)*

---

## Pre-Check (Run Before Executing Options 1, 2, or 3)

Ensure the Railway CLI path and secrets (`SCL_*` from Google Secret Manager or shell env) are loaded in the current shell without running full validation:

    export PATH="/workspace/.onboarding/bin:${HOME}/.local/bin:${PATH}"
    source ./scripts/load-env.sh
    command -v railway >/dev/null 2>&1 || ./scripts/cc-init.sh --skip-validate

---

## Option 1: Operate an Existing Project (`operate <project-slug>`)

1. If the user selected **Option 1** without naming `<project-slug>`, ask: *"Which `<project-slug>` would you like to lead?"* (or run **Option 3: Roster Discovery** first so they can pick from active crews).
2. Once `<project-slug>` is known, read and follow **`.agents/skills/cc-super-drive/SKILL.md`**:
   - Run `./scripts/cc-init.sh --mode operate --skip-cli --skip-validate`.
   - Derive the project token via `./scripts/derive-token.sh <project-slug>` and save session state to `/tmp/cc-session-${SCL_ORG:-default}-${PROJECT_SLUG}.env`.
   - Verify `https://<project-slug>.${SCL_CF_DOMAIN}/health`.
   - Execute all tasks remotely via `./scripts/mcp-call.sh <project-slug> tmux ...` and `./scripts/mcp-call.sh <project-slug> files ...`.

---

## Option 2: Bootstrap a New Isolated Project (`bootstrap <project-slug>`)

1. **Ask for `<project-slug>` first** (if not already provided):
   *"What `<project-slug>` (lowercase letters, numbers, and hyphens) should we use for the new isolated Railway worker?"*
2. **Resolve the `nexus-<project-slug>` GitHub repository** (if the user has not already supplied a repo URL):
   First check whether you have authenticated GitHub access in this environment — check `gh auth status`, a connected GitHub MCP/tool, **or** `git credential fill` for `host=github.com` verified against `https://api.github.com/user` (never print tokens):
   - **If you HAVE GitHub access:** Ask the user whether you should **create a new repository called `nexus-<project-slug>`** (private, initialized with **only `README.md`** on `main`—no `.gitignore`, no licence, since `corhub` refuses empty repos) under their GitHub account/org (`<login>`), **OR** ask them: *"Please provide the repo URL."*
     - If they ask you to create it, confirm the target GitHub owner/org (if multiple exist) and create it via `gh repo create <owner>/nexus-<project-slug> --private --add-readme` (or via GitHub REST API `POST /user/repos` / `POST /orgs/<org>/repos` with `{"name":"nexus-<project-slug>","private":true,"auto_init":true}` using the `git credential fill` token). Verify the created repo's `default_branch` is `main` (required by `corhub`; warn/rename if the account defaulted to `master`), export `NEXUS_GIT_REMOTE` with the created repository URL, and let the user know we will connect a fine-grained GitHub PAT scoped **only** to `<owner>/nexus-<project-slug>` (`Contents: Read and write`, with an expiry) on `https://<project-slug>.${SCL_CF_DOMAIN}/github-auth` during stand-up right after `/health` comes online (before launching Claude Code). If creation fails with `403` (insufficient token permissions), inform the user that you are unable to create a repo with the current GitHub token and ask them to provide the repo URL.
   - **If you do NOT have GitHub access:** Explicitly tell the user that you are **unable to create a repository because you do not have GitHub access**, and ask:
     *"Please provide the repo URL for `nexus-<project-slug>` (a new repo holding **only `README.md`** on `main`—tick 'Add a README file', leave `.gitignore` and licence at None—or an existing `corhub` project)."*
   - *(If the user prefers to create the repo while Railway builds, do not block provisioning—proceed immediately and collect the URL so we can complete pre-launch GitHub FGT setup in Step 5 before first run of Claude Code.)*
3. Proceed with **`.agents/skills/cc-dispatch-bootstrap/SKILL.md`**:
   - Run `./scripts/cc-init.sh --mode bootstrap --skip-validate`.
   - Derive the bearer token (`./scripts/derive-token.sh <project-slug>`) and provision the Cloudflare Tunnel + DNS (`./scripts/provision-cf-tunnel.sh <project-slug>`).
   - Stage `templates/railway-worker/` in `mktemp -d`, create standalone Railway project `cc-<project-slug>`, attach `/workspace` volume, set variables, and deploy with `railway up --detach`.
   - Poll `https://<project-slug>.${SCL_CF_DOMAIN}/health` until `{"ok":true}`, complete **Step 5 Pre-Launch Credentials Stand-Up** (primary `nexus-<project-slug>` Fine-Grained Token via `/github-auth` verified with `GET /github-auth/status`, plus one-time persistent `claude auth login` in `/terminal`), and then transition into **Option 1 (`cc-super-drive`)** to launch Claude Code with zero credential halt during `corhub` init.

---

## Option 3: Roster Discovery (`list`)

1. Run `./scripts/roster-discover.sh` (or query active `cc-*` / `rw-*` Cloudflare Tunnels and Railway projects):

       source ./scripts/load-env.sh
       ./scripts/roster-discover.sh || true
       if [ -n "${SCL_RAILWAY_API_TOKEN:-}" ]; then
         echo "=== Railway Projects ==="
         RAILWAY_API_TOKEN="${SCL_RAILWAY_API_TOKEN}" railway list || true
       fi

2. Present the table of discovered `<project-slug>` crews to the user and ask whether they want to **Lead (1)** one of them or **Bootstrap (2)** a new `<project-slug>`.
