# `cc-chauf` — Lightweight Chauffeur Runtime

> **Auto-synced runtime mirror** of `2ndcortex-labs/labs-cc-dispatch`.
> Do **not** edit files in this repository manually — all changes are synced automatically from `labs-cc-dispatch` via GitHub Actions.

## Quick Start (Antigravity or Codex)

1. Clone once on your workstation or always-on Mac mini:
   ```bash
   git clone https://github.com/2ndcortex-labs/cc-chauf.git
   ```
2. Open the `cc-chauf` folder in **Antigravity** or **Codex** (Mac App or CLI).
   - Both tools automatically ingest `AGENTS.md` and discover `.agents/skills/cc-chauf-drive/SKILL.md`.
3. Type:
   > `Pick up <worker-slug>`

The Chauffeur bootloader automatically refreshes `cc-chauf`, syncs `<org>/chauf-docs` (`shared/PLAYBOOK.md` + entire `workers/<slug>/` folder), checks Dispatch (`cc-dispatch.<domain>`) and live CC state, and resumes seamlessly.

---

## Optional: Running a Chauffeur on Pay-As-You-Go API / OpenRouter

### Codex CLI with OpenRouter (e.g., Gemini 4 Neon or Claude Sonnet)
Add a custom provider profile to `~/.codex/config.toml`:

```toml
[model_providers.openrouter]
name = "OpenRouter"
base_url = "https://openrouter.ai/api/v1"
env_key = "OPENROUTER_API_KEY"

[profiles.openrouter]
model_provider = "openrouter"
model = "google/gemini-4-neon"
```

Then run inside `cc-chauf`:
```bash
export OPENROUTER_API_KEY="sk-or-v1-..."
codex --profile openrouter
```

### Antigravity with a Gemini API Key
For metered API usage (Google AI Studio / Vertex AI) instead of a consumer Google AI Pro login, configure `GEMINI_API_KEY` per the official Antigravity docs (`https://antigravity.google/docs/install#using-a-gemini-api-key`).
