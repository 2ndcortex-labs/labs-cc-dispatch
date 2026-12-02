---
name: cc-super-docs
description: Scaffold, interview, author, and safely save a crew's super-docs (northstar.md, manifesto.md, BRIEF.md, PLAYBOOK_local.md, HANDOFF.md, DECISIONS.md, notes/*.md) in <roster>/super-docs before assigning a Super.
---

# Skill: Create & Author Super Docs (`crews/<project-slug>/`)

Use this skill inside a **Super session** (Antigravity or Codex running in `cc-super`) whenever:
- A brand-new **Crew** was provisioned (e.g. via **`+ New Crew`** on CC Dispatch — either **Roadwork** [`corhub`] or **Utility** [`bare`]) and does not yet have completed `super-docs`.
- The Operator asks to *"set up super-docs for `<slug>`"*, *"write/update the docs for `<slug>`"*, or *"prepare `<slug>` for a Super"*.
- `super-docs.sh hydrate <slug>` reveals empty/placeholder stubs in `crews/<slug>/` — **never start leading a crew until its 4 core direction docs are completed.**

---

## 0. Mental Model & Architecture (Explain Briefly If Asked)

- **Purpose:** `super-docs` is the **Super's external brain**. Because Super sessions (in Antigravity or Codex) are ephemeral and may hand off across hosts or tools, these markdown files tell the Super *what destination to lead this crew toward, what principles and guardrails to enforce, when to escalate to the Operator, and where the last shift stopped*.
- **Where they live:** In the roster's private `<roster>/super-docs` GitHub repository — **strictly separate** from the crew's code repository (`nexus-<slug>` or Utility `/workspace`).
  - `shared/PLAYBOOK.md` — Roster-wide operating policy (read-only during crew shifts; never modified by crew-scoped saves).
  - `crews/<slug>/` — This crew's own docs (all `.md` files here automatically appear as clickable chips with hover preview on the crew's CC Dispatch card).
- **Strict Separation from Claude Code:** Claude Code inside the crew never reads `super-docs`. Never mention `super-docs`, `cc-super`, `HANDOFF.md`, or `PLAYBOOK.md` in prompts sent to the crew.

---

## 1. Preflight & Resolve `<project-slug>`

1. Load roster environment and confirm access (if on a fresh machine or missing creds, run `super-preflight.sh` first):

       export PATH="/workspace/.onboarding/bin:${HOME}/.local/bin:${PATH}"
       source ./scripts/load-env.sh

2. Identify `<project-slug>` (lowercase letters, digits, hyphens). If not stated by the Operator, run `./scripts/roster-discover.sh` to list active crews and ask which crew to configure.
3. Check the crew's type (`Roadwork` [`corhub`] vs `Utility` [`bare`]) and live status from `./scripts/roster-discover.sh --json` (so `PLAYBOOK_local.md` and `BRIEF.md` match the crew accurately).

---

## 2. Scaffold or Inspect Existing `crews/<slug>/`

1. Check whether `crews/<slug>/` already exists in `<roster>/super-docs`:

       ./scripts/super-docs.sh hydrate "${PROJECT_SLUG}"

2. If `crews/<slug>/` does not exist yet (or is missing starter files), scaffold the stubs cleanly:

       ./scripts/super-docs.sh scaffold "${PROJECT_SLUG}"

3. Locate the local sparse-checkout folder to inspect/edit:

       DOCS_DIR="$(./scripts/super-docs.sh path "${PROJECT_SLUG}")"
       ls -la "${DOCS_DIR}"

4. Read existing files in `"${DOCS_DIR}"` and identify which ones are still default placeholder stubs vs. already filled in.

---

## 3. Focused Operator Interview (Complete Before Leading)

Do **not** ask 20 bureaucratic questions. If the Operator already pasted a brief, PRD, repo URL, or notes, extract everything you can first and ask **only** the missing high-signal questions (grouped cleanly in 1 short message):

1. **Destination (`northstar.md`):** What does "done / winning" look like for `<slug>`? What concrete outcomes or milestones define success?
2. **Principles & Quality Bar (`manifesto.md`):** What non-negotiables, style/architecture rules, security constraints, or UX standards must never be compromised?
3. **Scope & Context (`BRIEF.md`):** What is the project/product, target repo(s), tech stack, crew type (`Roadwork` vs `Utility`), key constraints, and current phase?
4. **Local Operating Rules (`PLAYBOOK_local.md`):**
   - What decisions can the Super make autonomously vs. **must escalate** to the Operator (via `request-feedback.sh`)?
   - Any crew-specific commands, test gates, deployment rules, or pacing/budget preferences?
   - For **Roadwork** (`corhub`) crews: note Roadwork / `nexus-<slug>` launch-check expectations. For **Utility** (`bare`) crews: note working directory (`/workspace`) and repo conventions.
5. **Optional Pre-Shift Context (`HANDOFF.md` & `DECISIONS.md`):** These two files are **maintained automatically by the Super across shifts** and do **not** need to be filled out before Shift 1 — only ask if there is already existing work in flight or pre-made decisions to record up front.
6. **Optional Deep Specs (`notes/*.md`):** Ask if the Operator has any API specs, design notes, or reference checklists worth saving as `notes/<topic>.md` (every `.md` file under `crews/<slug>/` automatically appears as a hover-preview chip on CC Dispatch).

---

## 4. Author the Docs Cleanly

Edit files **only** inside `"${DOCS_DIR}"` (`crews/<slug>/`):

### Required Before Assigning a Super (Direction & Guardrails)
- **`northstar.md`** — Crisp destination, target user/outcome, and measurable definition of done.
- **`manifesto.md`** — Guiding principles, quality bar, and hard red lines ("never do X").
- **`BRIEF.md`** — Concrete project overview, repo URLs, stack, constraints, and current scope.
- **`PLAYBOOK_local.md`** — Crew-specific overrides/additions to `shared/PLAYBOOK.md`: autonomy boundaries, verification gates, escalation triggers, and Roadwork vs Utility conventions.

### Auto-Maintained by Super Across Shifts (Optional Up Front)
- **`HANDOFF.md`** — Shift-to-shift baton updated automatically at the end of every shift *(only populate before Shift 1 if there is existing in-flight state or prerequisites to record)*.
- **`DECISIONS.md`** — Dated decision log (`YYYY-MM-DD — Decision — Rationale`) maintained across shifts *(only populate up front if key decisions are already locked in)*.
- **`notes/*.md`** *(optional)* — Focused reference specs, checklists, or research notes.

### Strict Guardrails
- **Zero secrets:** Never write tokens, PATs, API keys, passwords, cookies, or private credentials into any `.md` file (`super-docs.sh save` enforces a secret-scanner check and will reject them).
- **Strict scope isolation:** Never modify `shared/` or any other `crews/<other-slug>/` directory.
- **Concise & actionable:** Keep each file scannable (bulleted, concrete, easy for an ephemeral Super to act on in seconds on Turn 1).

---

## 5. Save, Push, & Confirm Shift Readiness

1. Show the Operator a short readiness checklist summarizing what was written in each file (and flag anything still TBD).
2. Commit and push safely (secret-guarded, crew-scoped, rebase-retry):

       ./scripts/super-docs.sh save "${PROJECT_SLUG}" "Initialize super-docs for ${PROJECT_SLUG}"

3. Confirm to the Operator:
   - All `.md` files are now live in `<roster>/super-docs/crews/${PROJECT_SLUG}/` and will appear as hover-preview chips on the **CC Dispatch** card for `${PROJECT_SLUG}`.
   - If the 4 core direction docs (`northstar.md`, `manifesto.md`, `BRIEF.md`, `PLAYBOOK_local.md`) are complete, let them know `${PROJECT_SLUG}` is ready for a Super (e.g. *"Super, take the lead on `${PROJECT_SLUG}`."*).
