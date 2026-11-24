---
name: cc-orchestrator-org-setup
description: >-
  Guides a user step-by-step through onboarding a new organization (or rotating an existing
  organization's secrets) onto its own isolated Google Cloud Secret Manager and gcloud config
  for labs-cce-railway-orchestrator. Use when the user asks to set up a new organization,
  onboard an org, configure Secret Manager for an org, or invokes /cc-orchestrator-org-setup.
---

# Skill: Organization Setup & Secret Manager Onboarding (`cc-orchestrator-org-setup`)

Use this skill in a new or existing session to set the stage for onboarding an organization onto its own isolated Google Cloud Secret Manager, direct the user to run the secret-safe interactive terminal wizard outside chat, and verify readiness once they return.

---

## Hard Security Rule
- **NEVER ask the user to paste secret values into chat** (`SCL_RAILWAY_API_TOKEN`, `SCL_CF_API_TOKEN`, `SCL_CLAUDE_CODE_OAUTH_TOKEN`, `SCL_CF_ACCESS_CLIENT_SECRET`, `SCL_MCP_BASE_SECRET`).
- **NEVER run `scripts/org-setup-gsm.sh` inside the agent terminal** — it requires an interactive local terminal (`-t 0`) so secret values stay hidden (`stty -echo`) and never enter chat transcripts.

---

## Step 1: Pre-Flight Context Check (Run Immediately)

Locate the repository root (`REPO_ROOT`) and check local tool readiness and any already-configured organizations:

```bash
export PATH="/workspace/.onboarding/bin:${HOME}/.local/bin:${PATH}"
if [ -x "./scripts/org-setup-gsm.sh" ]; then
  REPO_ROOT="$(pwd)"
elif [ -x "./labs-cce-railway-orchestrator/scripts/org-setup-gsm.sh" ]; then
  REPO_ROOT="$(pwd)/labs-cce-railway-orchestrator"
else
  REPO_ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
fi
echo "REPO_ROOT=${REPO_ROOT}"
for bin in gcloud node railway jq; do
  printf "%-10s " "${bin}:"
  command -v "${bin}" 2>/dev/null || echo "MISSING"
done
echo "--- Existing org profiles ---"
"${REPO_ROOT}/scripts/org-profile.sh" list || true
```

- If `gcloud`, `node` (`>=22`), `railway`, or `jq` is `MISSING`, report which tool is missing and offer to install it before proceeding.
- Note any already-configured org names so the user avoids accidental overwrites (or knows they can re-run the wizard on an existing org name to rotate secrets).

---

## Step 2: Set the Stage & Direct the User to the Local Terminal Wizard

Present the following clearly to the user (substituting the real `<REPO_ROOT>` path from Step 1, and `<org-name>` if the user already gave one):

1. **Context, Mental Model & Security Boundary (Plain Language — No Jargon):**
   Tell the user clearly and simply how the pieces fit together (so the word "project" is never confusing):
   - **How the system is organized (one org, two kinds of chat threads):**
     - **Organization Orchestration Environment:** The one-time foundation we are setting up right now for this organization (its isolated Google Cloud Secret Manager vault, Google login, Railway account, Cloudflare domain, and Claude subscription).
     - **Master Thread / Session *(what you're doing now)*:** The thread that manages the **Organization Orchestration Environment**—onboarding the org, setting up or rotating secrets, checking environment health, and viewing your fleet of workers.
     - **Worker Orchestration Threads *(separate sessions, 1 thread = 1 worker)*:** Once the org environment is set up, you open a **separate chat thread** for each individual app or work effort. Each Worker Thread creates and interactively guides its own isolated Claude Code container on Railway (`<worker-slug>`).
     - **Google Cloud Vault (GCP Project):** Google Cloud calls its billing/Secret Manager container a "Project." You only need **one** GCP Project for this entire organization's orchestration environment—it serves both the Master Thread and all of this org's Worker Threads (not one per app).
   - **Complete isolation:** No secrets, workspaces, containers, or project data are ever shared between organizations—and every Managed Worker runs in its own isolated container with its own private disk.
   - **Secret safety:** To keep your keys out of chat history and off your hard drive, you'll enter them directly in your local Terminal with hidden input; the script sends them straight to this organization's Google Secret Manager.
   *(Do not dump internal implementation jargon like `corhub`, `namespaced sessions/MCP entries`, or `CLOUDSDK_ACTIVE_CONFIG_NAME` in this intro.)*

2. **Explain Every Setting Needed & Offer Interactive Help:**
   Present a clean, plain-English table so a first-time user understands *what* each value does before running the wizard:

   - **Prerequisite — Google Cloud Vault:**
     - **Google account + GCP Project ID** *(billing enabled)* — Holds this organization's Secret Manager vault (one per organization).
     - Always explicitly include this callout: *"Don't have a Google Cloud vault (GCP Project with billing) set up yet? Start a separate session (or ask right here) to run **`cc-orchestrator-gcp-project-setup`** (`.agents/skills/cc-orchestrator-gcp-project-setup/SKILL.md`) for a step-by-step walkthrough before running the terminal command below."*
     - If the user asks for help setting up their Google account or GCP project right here, immediately read and follow **`.agents/skills/cc-orchestrator-gcp-project-setup/SKILL.md`**, then return to this skill.

   - **Helper Skill — Cloudflare Setup (`cloudflare-private-tunnels-env`):**
     - Always explicitly include this callout: *"Need to set up, audit, or retrieve the 6 Cloudflare values (`SCL_CF_*`)? Run the **`cloudflare-private-tunnels-env`** skill (in this session or a separate one)—it uses the Cloudflare MCP plugin to inspect your account, create/attach your Zero Trust Service Token automatically, and guide you through `SCL_CF_API_TOKEN`."*
     - If the user asks for help with the Cloudflare values right here, activate the **`cloudflare-private-tunnels-env`** skill if it is available in your skills list; otherwise fall back to `.agents/skills/cc-orchestrator-org-setup/references/credential-guide.md`.

   - **Shared Operator Settings** *(used by anyone operating workers in this org)*:
     | Setting | Description |
     | :--- | :--- |
     | `SCL_CF_DOMAIN` | Bare Cloudflare domain (e.g. `mytunnels.fyi`) under which private worker/tunnel subdomains are routed (`<worker>.mytunnels.fyi`). Must be an active zone protected by a wildcard Cloudflare Access self-hosted app (`*.<domain>`). |
     | `SCL_CF_ACCESS_CLIENT_ID` | Client ID (ends in `.access`) of a Cloudflare Zero Trust Service Token (`Zero Trust → Access → Service Auth → Service Tokens`). Must be included in a **Service Auth (`non_identity`)** policy on the `*.<SCL_CF_DOMAIN>` Access app — an `Allow` policy is not sufficient. Sent via `CF-Access-Client-Id`. |
     | `SCL_CF_ACCESS_CLIENT_SECRET` | Matching Client Secret (prefixed `cfast_`) for `SCL_CF_ACCESS_CLIENT_ID`, sent via `CF-Access-Client-Secret`. Shown only once at creation/rotation; distinct from a Cloudflare API token. |

   - **Admin Orchestrator Settings** *(needed to spin up new workers; operate-only teammates can skip)*:
     | Setting | Description |
     | :--- | :--- |
     | `SCL_RAILWAY_API_TOKEN` | Railway Account/Workspace API token so the orchestrator can create & deploy isolated worker containers. |
     | `SCL_CF_API_TOKEN` | Scoped Cloudflare API Token (User or Account-owned) with two policy blocks: (1) **Account** → **Cloudflare One Connectors: Write** (or **Cloudflare One Connector: cloudflared: Write** / **Cloudflare Tunnel: Edit** — *not* `Argo Tunnel (Legacy)`); (2) **Specified Domains (`SCL_CF_DOMAIN`)** → **DNS & Zones → DNS: Edit** (*not* `Zone DNS Settings` or `Account DNS Settings`). Shown only once at creation. |
     | `SCL_CF_ACCOUNT_ID` | 32-character Cloudflare Account ID owning the tunnels and Zero Trust Access config (visible in `dash.cloudflare.com/<account_id>` or on the domain's Overview page). |
     | `SCL_CF_ZONE_ID` | 32-character Cloudflare Zone ID for `SCL_CF_DOMAIN`, used to manage its DNS records (found on the domain's Overview page under **API**). |
     | `SCL_CLAUDE_CODE_OAUTH_TOKEN` | *(Optional — press Enter to skip)* Headless Claude Code token (`claude setup-token`). Workers default to persistent interactive `claude auth login` in `CLAUDE_CONFIG_DIR=/workspace/.config/claude` (which enables Remote Control); only needed if you explicitly want headless-only workers. |
     | `SCL_MCP_BASE_SECRET` | Master secret used to derive unique per-worker auth tokens — **press Enter in the wizard to auto-generate**. |

   - **Interactive Help Offer (Always Include):**
     Tell the user clearly:
     > *"Need help finding or creating any of these values? Just tell me which one(s) (for example, 'walk me through Cloudflare Access', 'where do I get my Railway token?', or 'walk me through all of them one by one') and I'll guide you step-by-step right here—keeping the actual secret values in your password manager until you run the terminal command."*
   - Whenever the user asks where or how to get any setting(s), read **`.agents/skills/cc-orchestrator-org-setup/references/credential-guide.md`** and guide them interactively one item (or group) at a time!

3. **Exact Command to Run in Local Terminal (Outside Chat):**
   ```bash
   <REPO_ROOT>/scripts/org-setup-gsm.sh
   ```
   *(If the user already named an org, include it: `<REPO_ROOT>/scripts/org-setup-gsm.sh <org-name>`.)*

4. **Print "What it walks you through":**
   1. Sets up a separate Google Cloud login for this organization and opens your browser to sign in.
   2. Lists your Google Cloud vaults (GCP Projects), lets you pick the one for this organization's orchestrator, and turns on Secret Manager for it.
   3. Prompts for your Cloudflare, Railway, and Claude tokens with **hidden input** (auto-generating `SCL_MCP_BASE_SECRET` if you hit Enter) and uploads them straight to Google Secret Manager without saving them to disk (re-running later safely rotates/updates them).
   4. Saves a small non-secret routing config for this org and runs a quick check confirming Secret Manager and Railway connect cleanly.

5. **Wait for Handoff:**
   Tell the user: *"Once your terminal prints `Done! Org '<name>' is configured and verified.`, come back here and say **done** (with the org name) so I can verify everything from this session and get you rolling."*

---

## Step 3: Verify After the User Returns ("done")

Once the user confirms the wizard completed:

1. Verify the non-secret org profile exists (never print or read secret values directly):
   ```bash
   export PATH="/workspace/.onboarding/bin:${HOME}/.local/bin:${PATH}"
   export SCL_ORG="<org-name>"
   "${REPO_ROOT}/scripts/org-profile.sh" show "${SCL_ORG}"
   ```
2. Run the orchestrator pre-flight check (use `--mode operate` if the user skipped admin secrets):
   ```bash
   "${REPO_ROOT}/scripts/cce-init.sh" --org "${SCL_ORG}" --mode bootstrap --skip-validate
   ```
3. Confirm:
   - `Organization: <org-name>`
   - `Secret Source: org:<org-name>/gcp-secret-manager:<gcp-project>`
   - `Shared Operator Environment Variables: READY` and `Admin Bootstrap Secrets: READY`
   - `railway whoami` succeeded
4. Offer to transition straight into **`.agents/skills/cc-orchestrator-orchestrate-claude/SKILL.md`** for `<org-name>` (e.g., **Fleet Discovery (`list`)**, **Bootstrap** a new worker, or **Operate** an existing worker).
