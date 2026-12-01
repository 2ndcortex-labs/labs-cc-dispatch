---
name: cc-chauf-docs
description: Scaffold, interview, author, and safely save a worker's chauf-docs (northstar.md, manifesto.md, BRIEF.md, PLAYBOOK_local.md, HANDOFF.md, DECISIONS.md, notes/*.md) in <org>/chauf-docs before starting a Chauffeur drive.
---

# Skill: Create & Author Chauf Docs (`workers/<project-slug>/`)

Use this skill inside a **Chauffeur session** (Antigravity or Codex running in `cc-chauf`) whenever:
- A brand-new **Bus** was provisioned (e.g. via **`+ New Bus`** on CC Dispatch — either **Coach** [`corhub`] or **Express** [`bare`]) and does not yet have completed `chauf-docs`.
- The Operator asks to *"set up chauf-docs for `<slug>`"*, *"write/update the docs for `<slug>`"*, or *"prepare `<slug>` for a drive"*.
- `chauf-docs.sh hydrate <slug>` reveals empty/placeholder stubs in `workers/<slug>/` — **never start driving a bus until its 4 core direction docs are completed.**

---

## 0. Mental Model & Architecture (Explain Briefly If Asked)

- **Purpose:** `chauf-docs` is the **Chauffeur's external brain**. Because Chauffeur sessions (in Antigravity or Codex) are ephemeral and may hand off across hosts or tools, these markdown files tell the Chauffeur *what destination to drive this worker toward, what principles and guardrails to enforce, when to escalate to the Operator, and where the last shift stopped*.
- **Where they live:** In the organization's private `<org>/chauf-docs` GitHub repository — **strictly separate** from the worker's code repository (`nexus-<slug>` or bare `/workspace`).
  - `shared/PLAYBOOK.md` — Org-wide operating policy (read-only during worker shifts; never modified by worker-scoped saves).
  - `workers/<slug>/` — This worker's own docs (all `.md` files here automatically appear as clickable chips with hover preview on the worker's CC Dispatch card).
- **Strict Separation from Claude Code:** Claude Code inside the worker never reads `chauf-docs`. Never mention `chauf-docs`, `cc-chauf`, `HANDOFF.md`, or `PLAYBOOK.md` in prompts sent to the worker.

---

## 1. Preflight & Resolve `<project-slug>`

1. Load org environment and confirm access (if on a fresh machine or missing creds, run `chauf-preflight.sh` first):

       export PATH="/workspace/.onboarding/bin:${HOME}/.local/bin:${PATH}"
       source ./scripts/load-env.sh

2. Identify `<project-slug>` (lowercase letters, digits, hyphens). If not stated by the Operator, run `./scripts/fleet-discover.sh` to list active workers and ask which worker to configure.
3. Check the worker's flavor (`corhub` vs `bare`) and live status from `./scripts/fleet-discover.sh --json` (so `PLAYBOOK_local.md` and `BRIEF.md` match the worker accurately).

---

## 2. Scaffold or Inspect Existing `workers/<slug>/`

1. Check whether `workers/<slug>/` already exists in `<org>/chauf-docs`:

       ./scripts/chauf-docs.sh hydrate "${PROJECT_SLUG}"

2. If `workers/<slug>/` does not exist yet (or is missing starter files), scaffold the stubs cleanly:

       ./scripts/chauf-docs.sh scaffold "${PROJECT_SLUG}"

3. Locate the local sparse-checkout folder to inspect/edit:

       DOCS_DIR="$(./scripts/chauf-docs.sh path "${PROJECT_SLUG}")"
       ls -la "${DOCS_DIR}"

4. Read existing files in `"${DOCS_DIR}"` and identify which ones are still default placeholder stubs vs. already filled in.

---

## 3. Focused Operator Interview (Complete Before Driving)

Do **not** ask 20 bureaucratic questions. If the Operator already pasted a brief, PRD, repo URL, or notes, extract everything you can first and ask **only** the missing high-signal questions (grouped cleanly in 1 short message):

1. **Destination (`northstar.md`):** What does "done / winning" look like for `<slug>`? What concrete outcomes or milestones define success?
2. **Principles & Quality Bar (`manifesto.md`):** What non-negotiables, style/architecture rules, security constraints, or UX standards must never be compromised?
3. **Scope & Context (`BRIEF.md`):** What is the project/product, target repo(s), tech stack, environment (`corhub` vs `bare`), key constraints, and current phase?
4. **Local Driving Rules (`PLAYBOOK_local.md`):**
   - What decisions can the Chauffeur make autonomously vs. **must escalate** to the Operator (via `request-feedback.sh`)?
   - Any worker-specific commands, test gates, deployment rules, or pacing/budget preferences?
   - For `corhub` workers: note Roadwork / `nexus-<slug>` launch-check expectations. For `bare` workers: note working directory (`/workspace`) and repo conventions.
5. **Optional Pre-Shift Context (`HANDOFF.md` & `DECISIONS.md`):** These two files are **maintained automatically by the Chauffeur across shifts** and do **not** need to be filled out before Shift 1 — only ask if there is already existing work in flight or pre-made decisions to record up front.
6. **Optional Deep Specs (`notes/*.md`):** Ask if the Operator has any API specs, design notes, or reference checklists worth saving as `notes/<topic>.md` (every `.md` file under `workers/<slug>/` automatically appears as a hover-preview chip on CC Dispatch).

---

## 4. Author the Docs Cleanly

Edit files **only** inside `"${DOCS_DIR}"` (`workers/<slug>/`):

### Required Before Starting a Drive (Direction & Guardrails)
- **`northstar.md`** — Crisp destination, target user/outcome, and measurable definition of done.
- **`manifesto.md`** — Guiding principles, quality bar, and hard red lines ("never do X").
- **`BRIEF.md`** — Concrete project overview, repo URLs, stack, constraints, and current scope.
- **`PLAYBOOK_local.md`** — Worker-specific overrides/additions to `shared/PLAYBOOK.md`: autonomy boundaries, verification gates, escalation triggers, and `corhub` vs `bare` driving conventions.

### Auto-Maintained by Chauffeur Across Shifts (Optional Up Front)
- **`HANDOFF.md`** — Shift-to-shift baton updated automatically at the end of every shift *(only populate before Shift 1 if there is existing in-flight state or prerequisites to record)*.
- **`DECISIONS.md`** — Dated decision log (`YYYY-MM-DD — Decision — Rationale`) maintained across shifts *(only populate up front if key decisions are already locked in)*.
- **`notes/*.md`** *(optional)* — Focused reference specs, checklists, or research notes.

### Strict Guardrails
- **Zero secrets:** Never write tokens, PATs, API keys, passwords, cookies, or private credentials into any `.md` file (`chauf-docs.sh save` enforces a secret-scanner check and will reject them).
- **Strict scope isolation:** Never modify `shared/` or any other `workers/<other-slug>/` directory.
- **Concise & actionable:** Keep each file scannable (bulleted, concrete, easy for an ephemeral Chauffeur to act on in seconds on Turn 1).

---

## 5. Save, Push, & Confirm Drive Readiness

1. Show the Operator a short readiness checklist summarizing what was written in each file (and flag anything still TBD).
2. Commit and push safely (secret-guarded, worker-scoped, rebase-retry):

       ./scripts/chauf-docs.sh save "${PROJECT_SLUG}" "Initialize chauf-docs for ${PROJECT_SLUG}"

3. Confirm to the Operator:
   - All `.md` files are now live in `<org>/chauf-docs/workers/${PROJECT_SLUG}/` and will appear as hover-preview chips on the **CC Dispatch** card for `${PROJECT_SLUG}`.
   - If the 4 core direction docs (`northstar.md`, `manifesto.md`, `BRIEF.md`, `PLAYBOOK_local.md`) are complete, let them know `${PROJECT_SLUG}` is ready to drive (e.g. *"Take the wheel on `${PROJECT_SLUG}`."*).
