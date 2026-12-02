# cc-super

Lightweight, read-only runtime workspace for **Super** (Superintendent) sessions (Antigravity & Codex) that lead isolated Railway Claude Code **Crews** (`Roadwork` or `Utility`) across a **Roster**.

> **Do not edit this repository directly.** It is automatically synced from `2ndcortex-labs/labs-cc-dispatch`.

## Quick Start

1. Clone this repo once on your machine (or open it in Codex / Antigravity).
2. Run preflight once on a fresh machine:
   ```bash
   ./scripts/super-preflight.sh --roster <roster> --gcp-project <gcp-project-id> --slug <crew-slug>
   ```
3. Say:
   > `Super, take the lead on <crew-slug>.`

The Super session automatically hydrates your roster's `super-docs` (`shared/PLAYBOOK.md` + `crews/<slug>/**`), checks CC Dispatch work orders and live crew status, and reports readiness before sending anything to Claude Code.
