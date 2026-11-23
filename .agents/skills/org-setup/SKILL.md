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

1. **Context & Security Boundary:**
   Explain that each organization gets its own isolated `gcloud` configuration, its own GCP Secret Manager project, its own non-secret local profile (`~/.config/cce-orchestrator/orgs/<org>.env`), and namespaced sessions/MCP entries—all sharing `2ndcortex-labs/corhub` as the worker shell. Secrets are entered directly in the user's local Terminal (hidden input) and never pasted into chat or written to disk.

2. **What to Have Ready Before Running:**
   - The **Google account** and **GCP Project ID** for this organization (billing enabled on the GCP project)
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
   1. Creates an isolated `gcloud` named configuration for the org and opens browser sign-in.
   2. Lists your GCP projects, lets you pick one, and enables `secretmanager.googleapis.com`.
   3. Prompts for `cce-orchestrator-shared` and `cce-orchestrator-admin` with **hidden input** (`stty -echo`), auto-generates `SCL_MCP_BASE_SECRET` if you hit Enter, and uploads straight to Secret Manager without writing any secret to disk (safely adds a new version if re-run later to rotate secrets).
   4. Saves the non-secret org profile (`~/.config/cce-orchestrator/orgs/<org>.env`) via `org-profile.sh init` and runs `cce-init.sh --mode bootstrap` to verify Secret Manager + `railway whoami`.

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
