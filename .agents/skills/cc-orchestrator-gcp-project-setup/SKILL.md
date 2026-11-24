---
name: cc-orchestrator-gcp-project-setup
description: >-
  Walks an operator step-by-step through choosing or creating a Google account, creating a
  dedicated Google Cloud (GCP) project for an organization, enabling billing (required for
  Secret Manager), and verifying readiness before running cc-orchestrator-org-setup. Use when
  the user asks how to set up a GCP project, needs a GCP Project ID with billing enabled, or
  invokes /cc-orchestrator-gcp-project-setup.
---

# Skill: Google Account & GCP Project Setup (`cc-orchestrator-gcp-project-setup`)

Use this skill to walk an operator step-by-step through preparing the **Google account** and **GCP Project ID (with billing enabled)** needed by `cc-orchestrator-org-setup` for a single organization. Keep every explanation in plain, jargon-free English and walk through one step at a time (waiting for the user to confirm each step if they are doing it live).

---

## Hard Security Rule
- **NEVER ask the user for passwords, credit card details, or API tokens/secrets.** Everything in this walkthrough happens directly in the user's own browser on Google Cloud Console.

---

## Opening Context (Plain Language)

Start by setting clear, reassuring expectations (and clearing up the word "project" right away):
- **One vault for this organization's entire orchestration environment:** Even though Google Cloud calls its container a **"Project"**, you are only creating **one** Google Cloud Project for this organization—not one per app or repository.
- **How threads use it:** Your **Master Thread** manages this organization's orchestration environment (secrets, org setup, fleet status), and later you'll open a **separate Worker Orchestration Thread** for each individual isolated Claude Code container on Railway (`1 Worker Thread = 1 isolated worker`). All of them read credentials safely from this single org vault.
- **Complete isolation:** This Google Cloud vault belongs exclusively to this organization—no secrets, accounts, containers, or project data are ever shared with any other organization.
- **Why billing is required & what it costs:** Google requires a billing account attached before Secret Manager can be turned on, **but** usage here is tiny—Google's free tier includes 6 active secret versions and 10,000 reads/month free, and above that it's roughly \$0.06/secret/month (pennies). We'll also include an optional 30-second step to set a \$5/month budget alert for peace of mind.

Ask the operator:
> **Which organization's orchestration environment are we setting this up for, and do you already have a Google account (e.g. a Google Workspace email for this org) you want to use?**

---

## Step 1: Google Account Selection
- **Best choice for teams:** Use a **Google Workspace** account belonging to that organization (makes sharing secret access with teammates easy later).
- **Solo or no Workspace yet:** Use an existing Google account or create a dedicated one at https://accounts.google.com/signup.
- Remind the user: when opening Google Cloud Console links below, glance at the **profile icon in the top-right corner** to make sure they're signed into **this** organization's Google account (not a personal account by mistake).

---

## Step 2: Create a Dedicated GCP Project (and Copy Its Project ID)

Guide the user to https://console.cloud.google.com/projectcreate:
1. **Project name:** Pick something clear like `<org>-orchestrator` (for example, `acme-orchestrator`).
2. **Project ID:** Look directly underneath the Project name field—Google auto-generates a globally unique **Project ID** (lowercase letters, numbers, and hyphens, e.g. `acme-orchestrator-4821`). They can click **Edit** to customize it now, because **Project ID cannot be changed after creation**.
3. **Organization / Location (if shown):** Select the organization's domain if using Google Workspace, or leave as *No organization* for a standalone Google account.
4. Click **Create** and wait ~15 seconds for the project to appear, then click **Select Project** in the notification banner.
5. Have the user note down the exact **Project ID** (not the display name—the lowercase ID with hyphens).

---

## Step 3: Enable Billing on the Project

Guide the user to https://console.cloud.google.com/billing/linkedaccount (confirming the new project is selected in the top-left project dropdown):
- **If a billing account already exists for this org:** Click **Link a billing account** → choose the org's billing account → click **Set account**.
- **If this is the org's first GCP project:** Click **Manage billing accounts** → **Create account** → enter billing profile & payment method → return to https://console.cloud.google.com/billing/linkedaccount and link it to the new project.
- *(Optional, recommended)* **Set a \$5/month budget alert** at https://console.cloud.google.com/billing/budgets (**Create budget** → select this project → target amount \$5 → email alerts at 50%/90%/100%).

---

## Step 4: Verify Secret Manager Can Be Enabled (Optional Browser Check)

Let the user know:
- The `cc-orchestrator-org-setup` wizard will enable the Secret Manager API automatically, **or** they can test right now that billing is active by opening https://console.cloud.google.com/apis/library/secretmanager.googleapis.com (with the new project selected in the top-left) and clicking **Enable**.
- **If an IT admin created the project instead of the user**, they only need these IAM roles on the project:
  - For initial setup: **Secret Manager Admin** (`roles/secretmanager.admin`) — plus **Service Usage Admin** (`roles/serviceusage.serviceUsageAdmin`) if the Secret Manager API isn't enabled yet.
  - For day-to-day operators later: **Secret Manager Secret Accessor** (`roles/secretmanager.secretAccessor`) on the secret(s) they should access.

---

## Step 5: Confirm Readiness & Hand Off to `cc-orchestrator-org-setup`

Ask the user to confirm they have these three items ready (none of these are secret):
1. **Google account email** for this organization
2. **GCP Project ID** (lowercase, e.g. `acme-orchestrator-4821`)
3. **Billing enabled** on that project

Once confirmed, summarize their ready-to-use values cleanly and tell them:
> **Your Google Cloud project is ready!** You can now run **`cc-orchestrator-org-setup`** (either right here by saying `run cc-orchestrator-org-setup`, or back in your `cc-orchestrator-org-setup` session) and pick `<gcp-project-id>` when the wizard prompts you.
