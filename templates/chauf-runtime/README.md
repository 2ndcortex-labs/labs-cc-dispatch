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
