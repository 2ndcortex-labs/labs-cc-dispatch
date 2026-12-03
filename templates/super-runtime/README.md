# cc-super

Lightweight, read-only runtime workspace for **Super** (Superintendent) sessions (Antigravity & Codex) that stand up **Projects** (`northstar.md`, `manifesto.md`, `geometry.md`), configure per-Crew **Charters**, **Super-side context**, and **tooling secret stores**, and lead isolated Railway Claude Code **Crews** (`🚧 Roadwork` or `🔧 Utility`) across a **Roster**.

> **Do not edit this repository directly.** It is automatically synced from `2ndcortex-labs/labs-cc-dispatch`.

## Quick Start

1. Clone this repo once on your machine (or open it in Codex / Antigravity).
2. Run preflight once on a fresh machine:
   ```bash
   ./scripts/super-preflight.sh --roster <roster> --gcp-project <gcp-project-id> --slug <crew-slug>
   ```
3. Choose what you need:
   - **Stand up a brand-new Project (1 Project → N Crews):**
     > `Let's stand up project <project-slug> — grill me through northstar, manifesto, and geometry.`
   - **Stand up a new Crew (Charter, Brief, Playbook, & Tooling Secrets):**
     > `Set up super-docs and tooling secrets for crew <crew-slug> under project <project-slug>.`
   - **Lead an existing Crew:**
     > `Super, take the lead on <crew-slug>.`

The Super automatically checks whether you are in **Project stand-up**, **Crew stand-up**, or **Shift resume** mode, hydrates `<roster>/super-docs` (`shared/PLAYBOOK.md`, parent `projects/<project>/` docs, and the crew's isolated folder), verifies Dispatch work orders and live crew status, and reports readiness before sending anything to Claude Code.
