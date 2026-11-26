# `cc-orca` — Lightweight Orca Runtime

> **Auto-synced runtime mirror** of `2ndcortex-labs/labs-cc-railway-orchestrator`.
> Do **not** edit files in this repository manually — all changes are synced automatically from `labs-cc-railway-orchestrator` via GitHub Actions.

## Quick Start (Antigravity or Codex)

1. Clone once on your workstation or always-on Mac mini:
   ```bash
   git clone https://github.com/2ndcortex-labs/cc-orca.git
   ```
2. Open the `cc-orca` folder in **Antigravity** or **Codex** (Mac App or CLI).
   - Both tools automatically ingest `AGENTS.md` and discover `.agents/skills/cc-orchestrator-operate-claude-worker/SKILL.md`.
3. Type:
   > `Pick up <worker-slug>`

The Orca bootloader automatically refreshes `cc-orca`, syncs `<org>/orca-docs` (`shared/PLAYBOOK.md` + entire `workers/<slug>/` folder), checks the D1 orderbook and live CC state, and resumes seamlessly.
