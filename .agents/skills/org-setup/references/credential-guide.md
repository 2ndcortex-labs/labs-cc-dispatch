# Credential Lookup Guide (For Interactive `org-setup` Help)

Use this reference whenever an operator asks **"what is `<setting>`?"** or **"where/how do I get `<setting>`?"** during `org-setup`. Walk through only the setting(s) they asked about, one at a time, and remind them **never to paste secret values into chat**—keep them in a password manager or scratchpad until they run the local terminal wizard.

---

## 1. Google Cloud Vault (`GCP Project ID`)
- **What it is:** The single Google Cloud container where this organization's Secret Manager vault lives (one per organization—it serves *all* workers/projects this organization creates later).
- **How to set it up:** Follow **`.agents/skills/gcp-project-setup/SKILL.md`** (or run `gcp-project-setup` in a separate session).

---

## 2. Cloudflare Domain (`SCL_CF_DOMAIN`)
- **What it is:** The root domain managed in Cloudflare under which each managed worker gets its own private subdomain (`https://<worker-slug>.<domain>`), e.g., `mytunnels.fyi`.
- **Where to find it:**
  1. Open https://dash.cloudflare.com and sign in to this organization's Cloudflare account.
  2. In the left sidebar, open **Websites** (or **Account Home**) and pick the root domain you want to use for worker tunnels.
  3. Copy just the bare root domain (no `https://`, no `*.`, no trailing slash)—for example: `mytunnels.fyi`.

---

## 3. Cloudflare Account ID & Zone ID (`SCL_CF_ACCOUNT_ID`, `SCL_CF_ZONE_ID`)
- **What they are:** Non-secret identifiers telling the orchestrator which Cloudflare account should own new tunnels (`Account ID`) and which DNS zone should receive `<worker-slug>.<domain>` CNAME records (`Zone ID`).
- **Where to find them:**
  1. Open https://dash.cloudflare.com and click your domain (`SCL_CF_DOMAIN`).
  2. On the domain's **Overview** page, scroll down the right-hand sidebar to the **API** section.
  3. Copy both **Zone ID** (`SCL_CF_ZONE_ID`) and **Account ID** (`SCL_CF_ACCOUNT_ID`).

---

## 4. Cloudflare API Token (`SCL_CF_API_TOKEN`) — *Admin only*
- **What it is:** Lets the orchestrator automatically create Cloudflare Tunnels (`rw-<worker-slug>`) and DNS CNAME records whenever you bootstrap a new worker.
- **How to create it:**
  1. Open https://dash.cloudflare.com/profile/api-tokens.
  2. Click **Create Token** → scroll down to **Create Custom Token** → **Get started**.
  3. Give it a clear name like `orchestrator-tunnels-dns`.
  4. Under **Permissions**, add two rows:
     - **Account** → **Cloudflare Tunnel** → **Edit**
     - **Zone** → **DNS** → **Edit**
  5. Under **Account Resources**, select this organization's Cloudflare account.
  6. Under **Zone Resources**, select **Include → Specific zone → `<your SCL_CF_DOMAIN>`**.
  7. Click **Continue to summary** → **Create Token**, then copy the token (shown once) into your password manager.

---

## 5. Cloudflare Zero Trust Service Token (`SCL_CF_ACCESS_CLIENT_ID`, `SCL_CF_ACCESS_CLIENT_SECRET`)
- **What they are:** A machine-to-machine keypair that lets your orchestrator pass through Cloudflare Zero Trust Access to reach private worker URLs (`https://<worker-slug>.<domain>`), while blocking everyone else on the internet.
- **How to create it:**
  1. Open Cloudflare Zero Trust at https://one.dash.cloudflare.com (select this organization's account).
  2. Go to **Access** → **Service Auth** → **Service Tokens** → click **Create Service Token**.
  3. Name it something like `orchestrator-workers` and pick a duration (e.g., 1 year).
  4. Click **Generate token** and save both:
     - **Client ID** (`CF-Access-Client-Id`) → `SCL_CF_ACCESS_CLIENT_ID`
     - **Client Secret** (`CF-Access-Client-Secret`) → `SCL_CF_ACCESS_CLIENT_SECRET` *(shown only once!)*
  5. **Make sure an Access Application protects `*.<SCL_CF_DOMAIN>`:**
     - Go to **Access** → **Applications** → **Add an application** → **Self-hosted**.
     - Set subdomain to `*` and domain to `<SCL_CF_DOMAIN>`.
     - Add a **Service Auth** policy allowing this Service Token (and optionally a second **Allow** policy for your team's emails so humans can open `/terminal` in their browser!).

---

## 6. Railway API Token (`SCL_RAILWAY_API_TOKEN`) — *Admin only*
- **What it is:** Lets the orchestrator provision isolated Railway projects (`rw-<worker-slug>`), attach `/workspace` volumes, set container variables, and deploy worker images.
- **How to create it:**
  1. Open https://railway.com/account/tokens (signed into this organization's Railway account).
  2. Click **New Token**, give it a name like `orchestrator-admin`, and select the organization's Railway workspace (or **No team / Account** if using a personal workspace—note: **Account** or **Workspace** token with project creation permissions, not a single-project token!).
  3. Click **Create** and copy the token (shown once) into your password manager.

---

## 7. Claude Code OAuth Token (`SCL_CLAUDE_CODE_OAUTH_TOKEN`) — *Admin only*
- **What it is:** Lets Claude Code run headlessly inside each isolated Railway worker container using this organization's Claude subscription without interactive browser login on every container.
- **How to generate it (in your local Terminal, outside chat):**
  - If Claude Code CLI is already installed on your machine:
    ```bash
    claude setup-token
    ```
  - If Claude Code CLI is not installed locally (Node.js is already installed on this Mac):
    ```bash
    npx -y @anthropic-ai/claude-code setup-token
    ```
  - Follow the browser login prompt for this organization's Claude account, then copy the generated token into your password manager.

---

## 8. Master Worker Secret (`SCL_MCP_BASE_SECRET`) — *Admin only (Auto-generated!)*
- **What it is:** A 64-character random hex secret used by the orchestrator to mathematically derive a unique bearer token for every worker (`HMAC-SHA256(secret, worker-slug)`), so you never need a token database.
- **How to get it:** **You don't need to create this ahead of time!** Just press **Enter** when the terminal wizard asks for `SCL_MCP_BASE_SECRET`, and it will automatically generate a cryptographically secure 64-character hex value (`openssl rand -hex 32`) and save it straight to Google Secret Manager.
  - *(Only enter an existing value if you are migrating an already-running orchestrator and want to preserve existing worker tokens.)*
