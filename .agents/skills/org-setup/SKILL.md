---
name: org-setup
description: >-
  Guides a user step-by-step through onboarding a new organization (or rotating an existing
  organization's secrets) onto its own isolated Google Cloud Secret Manager and gcloud config
  for labs-cce-railway-orchestrator. Use when the user asks to set up a new organization,
  onboard an org, configure Secret Manager for an org, or invokes /org-setup.
---

# Skill: Organization Setup & Secret Manager Onboarding (`org-setup`)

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

1. **Context & Security Boundary (Plain Language — No Jargon):**
   Tell the user clearly and simply:
   - Each organization is **completely isolated**—it gets its own Google Cloud Secret Manager vault, Google sign-in, Railway account, and Cloudflare domain. No secrets, workspaces, containers, or project data are ever shared between organizations.
   - To keep your keys out of chat history and off your hard drive, you'll enter them directly in your local Terminal with hidden input; the script sends them straight to this organization's Google Secret Manager.
   *(Do not dump internal implementation jargon like `corhub`, `namespaced sessions/MCP entries`, or `CLOUDSDK_ACTIVE_CONFIG_NAME` in this intro.)*

2. **What to Have Ready Before Running:**
   - **Google account + GCP Project ID (with billing enabled)** for this organization.
     - Always explicitly include this callout for the user: *"Don't have a GCP Project with billing set up yet? Start a separate session (or ask right here) to run **`gcp-project-setup`** (`.agents/skills/gcp-project-setup/SKILL.md`) for a step-by-step walkthrough before running the terminal command below."*
     - If the user asks for help setting up their Google account or GCP project right here, immediately read and follow **`.agents/skills/gcp-project-setup/SKILL.md`**, then return to this skill.
   - **Shared operator settings (`cce-orchestrator-shared`):**
     - `SCL_CF_DOMAIN` (root Cloudflare domain, e.g. `mytunnels.fyi`)
     - `SCL_CF_ACCESS_CLIENT_ID`
     - `SCL_CF_ACCESS_CLIENT_SECRET`
   - **Admin bootstrap settings (`cce-orchestrator-admin`)** *(optional for operate-only teammates)*:
     - `SCL_RAILWAY_API_TOKEN`
     - `SCL_CF_API_TOKEN`
     - `SCL_CF_ACCOUNT_ID`
     - `SCL_CF_ZONE_ID`
     - `SCL_CLAUDE_CODE_OAUTH_TOKEN` *(from `claude setup-token`)*
     - `SCL_MCP_BASE_SECRET` *(optional — press Enter in the wizard to auto-generate a fresh 64-char hex secret)*

3. **Exact Command to Run in Local Terminal (Outside Chat):**
   ```bash
   <REPO_ROOT>/scripts/org-setup-gsm.sh
   ```
   *(If the user already named an org, include it: `<REPO_ROOT>/scripts/org-setup-gsm.sh <org-name>`.)*

4. **Print "What it walks you through":**
   1. Sets up a separate Google Cloud login for this organization and opens your browser to sign in.
   2. Lists your Google Cloud projects, lets you pick one, and turns on Secret Manager for it.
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
4. Offer to transition straight into **`.agents/skills/orchestrate-claude/SKILL.md`** for `<org-name>` (e.g., **Fleet Discovery (`list`)**, **Bootstrap** a new worker, or **Operate** an existing worker).
