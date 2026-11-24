# Credential Lookup Guide (For Interactive `cc-orchestrator-org-setup` Help)

Use this reference whenever an operator asks **"what is `<setting>`?"** or **"where/how do I get `<setting>`?"** during `cc-orchestrator-org-setup`. Walk through only the setting(s) they asked about, one at a time, and remind them **never to paste secret values into chat**—keep them in a password manager or scratchpad until they run the local terminal wizard.

---

## 1. Google Cloud Vault (`GCP Project ID`)
- **What it is:** The single Google Cloud container where this organization's Secret Manager vault lives (one per organization—it serves *all* workers/projects this organization creates later).
- **How to set it up:** Follow **`.agents/skills/cc-orchestrator-gcp-project-setup/SKILL.md`** (or run `cc-orchestrator-gcp-project-setup` in a separate session).

---

## 2. Cloudflare Settings (`SCL_CF_*`) — Automated Helper First
- **Preferred automated path:** If the **`cloudflare-private-tunnels-env`** skill is available in your session (e.g., `~/.gemini/config/skills/cloudflare-private-tunnels-env/SKILL.md`), use it first—it connects via the Cloudflare MCP plugin to audit your account/zones, create & attach the Zero Trust Service Token to a reusable `non_identity` policy on `*.<domain>`, and provision or validate `SCL_CF_API_TOKEN`.
- **Manual fallback:** Use Sections 2a–5 below if `cloudflare-private-tunnels-env` or the Cloudflare MCP plugin is not installed.

### 2a. Cloudflare Domain (`SCL_CF_DOMAIN`)
- **What it is:** The bare Cloudflare domain (e.g., `mytunnels.fyi`) under which private worker/tunnel subdomains are routed (`<worker>.mytunnels.fyi`). Must be an active zone protected by a wildcard Cloudflare Access self-hosted app (`*.<domain>`).
- **Where to find it:**
  1. Open https://dash.cloudflare.com and sign in to this organization's Cloudflare account.
  2. In the left sidebar, open **Websites** (or **Account Home**) and pick the active domain you want to use for worker tunnels.
  3. Enter just the bare domain (no `https://`, no `*.`, no trailing slash)—for example: `mytunnels.fyi`.

---

## 3. Cloudflare Account ID & Zone ID (`SCL_CF_ACCOUNT_ID`, `SCL_CF_ZONE_ID`)
- **What they are:**
  - `SCL_CF_ACCOUNT_ID`: 32-character Cloudflare Account ID that owns the Cloudflare Tunnels and Zero Trust Access configuration.
  - `SCL_CF_ZONE_ID`: 32-character Cloudflare Zone ID for `SCL_CF_DOMAIN`, used to manage its DNS records.
- **Where to find them:**
  1. Open https://dash.cloudflare.com and click your domain (`SCL_CF_DOMAIN`).
  2. Note that your **Account ID** is also visible directly in the browser URL (`dash.cloudflare.com/<account_id>`).
  3. On the domain's **Overview** page, scroll down the right-hand sidebar to the **API** section and copy both **Zone ID** (`SCL_CF_ZONE_ID`) and **Account ID** (`SCL_CF_ACCOUNT_ID`).

---

## 4. Cloudflare API Token (`SCL_CF_API_TOKEN`) — *Admin only*
- **What it is:** Scoped Cloudflare API Token (User or Account-owned) used to create/manage Cloudflare Tunnels and DNS records. Distinct from your Cloudflare Access Service Token.
- **How to create it:**
  1. Open https://dash.cloudflare.com/profile/api-tokens (or **Manage Account → Account API Tokens** for an account-owned token).
  2. Click **Create Token** → **Create Custom Token** → **Get started**.
  3. Give it a clear name like `orchestrator-tunnels-dns`.
  4. Configure **two policy blocks** in the token builder:
     - **Policy 1 (Account):** Target this organization's account → **Cloudflare One Connectors: Write** *(or **Cloudflare One Connector: cloudflared: Write** / **Cloudflare Tunnel: Edit** — **NOT** `Argo Tunnel (Legacy)`)*
     - **Policy 2 (Specified Domains — `SCL_CF_DOMAIN`):** **DNS & Zones** → **DNS: Edit** *(**NOT** `Zone DNS Settings` or `Account DNS Settings`)*
  5. Click **Continue to summary** → **Create Token**, then copy the token (displayed only once at creation) into your password manager.

---

## 5. Cloudflare Zero Trust Service Token (`SCL_CF_ACCESS_CLIENT_ID`, `SCL_CF_ACCESS_CLIENT_SECRET`)
- **What they are:** A machine-to-machine keypair sent via `CF-Access-Client-Id` and `CF-Access-Client-Secret` headers so the orchestrator can pass through Cloudflare Zero Trust Access to reach private worker URLs (`https://<worker>.<SCL_CF_DOMAIN>`). Distinct from a Cloudflare API token.
- **How to create it:**
  1. Open Cloudflare Zero Trust at https://one.dash.cloudflare.com (select this organization's account).
  2. Go to **Access** → **Service Auth** → **Service Tokens** → click **Create Service Token**.
  3. Name it something like `orchestrator-workers` and pick a duration (e.g., 1 year).
  4. Click **Generate token** and save both:
     - **Client ID** (ends in `.access`) → `SCL_CF_ACCESS_CLIENT_ID`
     - **Client Secret** (prefixed `cfast_`, displayed only once at creation/rotation and cannot be retrieved later) → `SCL_CF_ACCESS_CLIENT_SECRET`
  5. **Protect `*.<SCL_CF_DOMAIN>` with a wildcard Self-Hosted Access Application:**
     - Go to **Access** → **Applications** → **Add an application** → **Self-hosted**.
     - Set subdomain to `*` and domain to `<SCL_CF_DOMAIN>`.
     - Add a **Service Auth (`non_identity`)** policy that includes this Service Token — **important: an `Allow` policy is NOT sufficient for Service Tokens!**
     - *(Optionally add a separate **Allow** policy for your team's emails so humans can open `/terminal` in their browser.)*

---

## 6. Railway API Token (`SCL_RAILWAY_API_TOKEN`) — *Admin only*
- **What it is:** Lets the orchestrator provision isolated Railway projects (`rw-<worker-slug>`), attach `/workspace` volumes, set container variables, and deploy worker images.
- **How to create it:**
  1. Open https://railway.com/account/tokens (signed into this organization's Railway account).
  2. Click **New Token**, give it a name like `orchestrator-admin`, and select the organization's Railway workspace (or **No team / Account** if using a personal workspace—note: **Account** or **Workspace** token with project creation permissions, not a single-project token!).
  3. Click **Create** and copy the token (shown once) into your password manager.

---

## 7. Claude Code OAuth Token (`SCL_CLAUDE_CODE_OAUTH_TOKEN`) — *Optional (Admin only, Headless Fallback)*
- **Default behavior (Recommended):** You can **skip this** by pressing **Enter** in the setup wizard! Workers default to **persistent interactive OAuth login** (`CLAUDE_CONFIG_DIR=/workspace/.config/claude`), where you sign in once per worker via `claude auth login` in `/terminal`. That login survives redeploys and **enables Claude Code Remote Control (`/remote-control`)** from your phone or `claude.ai/code`.
- **When you'd want this optional token:** Only if you explicitly want zero-touch headless-only workers and do **not** need Remote Control (note: `CLAUDE_CODE_OAUTH_TOKEN` disables Remote Control whenever set on a worker).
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
