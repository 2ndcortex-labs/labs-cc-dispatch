---
name: cc-super-docs
description: Formalized voice-interactive router for creating, auditing, and updating a crew's super-docs in <roster>/super-docs/crews/<slug>/. Inspects existing docs and routes cleanly through the 3 focused grilling skills in dependency order: cc-super-manifesto (northstar.md + manifesto.md), cc-super-brief (BRIEF.md), and cc-super-playbook (PLAYBOOK_local.md).
---

# Skill: Super Docs Router (`cc-super-docs` · `crews/<project-slug>/`)

Use this skill inside a **Super session** (Antigravity or Codex running in `cc-super`) whenever:
- A brand-new **Crew** (`Roadwork` or `Utility`) was provisioned via **`+ New Crew`** on CC Dispatch and needs its direction & scoping docs created before assigning a Super.
- The Operator asks to *"set up super-docs for `<slug>`"*, *"scope `<slug>`"*, *"grill me on `<slug>`"*, or *"update the docs for `<slug>`"*.
- `super-docs.sh hydrate <slug>` reveals empty or placeholder stubs in `crews/<slug>/` — **never start leading a crew until its 4 core Operator-owned docs are completed.**

---

## 0. Architecture & Separation of Concerns

All crew direction docs live in the roster's private **`<roster>/super-docs`** GitHub repo under **`crews/<slug>/`** — **strictly separate** from the crew's code repo (`nexus-<slug>` or Utility `/workspace`). Every `.md` file under `crews/<slug>/` automatically appears as a clickable chip with hover preview on the crew's **CC Dispatch** card.

Claude Code inside the Crew **never reads `super-docs`**. Never mention `super-docs`, `cc-super`, `northstar.md`, `manifesto.md`, `BRIEF.md`, `PLAYBOOK_local.md`, or `HANDOFF.md` in prompts sent to Claude Code.

### The 3-Stage Doc Creation Pipeline (Strict Dependency Order)
Each stage is a dedicated, voice-interactive grilling skill following `references/voice-grill-protocol.md` (1 sharp question per turn, short spoken prose, concrete defaults, Flip-Test pushback against platitudes):

| Stage | Skill | Produces | Concern |
|---|---|---|---|
| **1** | **`.agents/skills/cc-super-manifesto/SKILL.md`** | `northstar.md` + `manifesto.md` | Pure enduring purpose, North Star signal, non-goals, craft convictions, ranked trade-offs, red lines. Zero stack details or policing. |
| **2** | **`.agents/skills/cc-super-brief/SKILL.md`** | `BRIEF.md` *(+ optional `notes/*.md`)* | Concrete operational reality: Crew Type (`Roadwork` / `Utility`), repos, stack, environments/URLs, current horizon & external constraints. |
| **3** | **`.agents/skills/cc-super-playbook/SKILL.md`** | `PLAYBOOK_local.md` | Delta-only overrides to `shared/PLAYBOOK.md`: Super autonomy vs `request-feedback.sh` escalation, test/preview gates, Roadwork/Utility rules & pacing. |

*(Shift-to-shift **`HANDOFF.md`** and append-only **`DECISIONS.md`** are maintained automatically by the Super during shifts and are optional before Shift 1 unless existing work or prior rulings need to be captured.)*

---

## 1. Preflight, Hydrate & Audit Readiness

1. Load roster environment and confirm access (if on a fresh machine or missing creds, run `./scripts/super-preflight.sh` first):

       export PATH="/workspace/.onboarding/bin:${HOME}/.local/bin:${PATH}"
       source ./scripts/load-env.sh

2. Identify `<project-slug>` (lowercase letters, digits, hyphens). If omitted, run `./scripts/roster-discover.sh` to list active crews and ask which crew to configure.
3. Hydrate and locate the crew's local sparse-checkout folder (scaffolding starter stubs if missing):

       ./scripts/super-docs.sh hydrate "${PROJECT_SLUG}"
       DOCS_DIR="$(./scripts/super-docs.sh path "${PROJECT_SLUG}")"
       [ -d "${DOCS_DIR}" ] || ./scripts/super-docs.sh scaffold "${PROJECT_SLUG}" --no-push

4. Inspect all 4 Operator-owned docs (`northstar.md`, `manifesto.md`, `BRIEF.md`, `PLAYBOOK_local.md`) plus `shared/PLAYBOOK.md` and live Crew Type (`Roadwork` vs `Utility`) from `./scripts/roster-discover.sh --json`.
5. Give the Operator a **brief spoken-friendly status check** (3–4 lines max) showing which of the 3 stages are **done**, **stub/empty**, or **requested for revision**, and confirm starting with the earliest incomplete stage.

---

## 2. Execute Focused Grilling Skills in Order

Read `references/voice-grill-protocol.md` and run **only the needed stages** in dependency order (each stage commits/saves cleanly upon confirmation, or you may save at the end of each stage so progress is never lost):

1. **Stage 1 — `northstar.md` + `manifesto.md`:** Read and execute `../cc-super-manifesto/SKILL.md`.
2. **Stage 2 — `BRIEF.md` (+ optional `notes/*.md`):** Read and execute `../cc-super-brief/SKILL.md`.
3. **Stage 3 — `PLAYBOOK_local.md`:** Read and execute `../cc-super-playbook/SKILL.md`.

*(If the Operator asked to revise only one specific doc — e.g., "update the brief for `alpha`" — jump directly to that single skill after reading the other docs for consistency.)*

---

## 3. Cross-Document Consistency Audit & Handoff

Once the required stages are written:
1. Check across all 4 files (`northstar.md`, `manifesto.md`, `BRIEF.md`, `PLAYBOOK_local.md`):
   - **Zero boundary leaks:** `northstar.md` & `manifesto.md` contain zero downstream doc references, zero stack details, and zero policing prose; `BRIEF.md` contains zero escalation/policing rules; `PLAYBOOK_local.md` is strictly a delta over `shared/PLAYBOOK.md`.
   - **Zero contradictions** between purpose, trade-offs, concrete scope, and escalation gates.
   - **Zero secrets** anywhere under `crews/<slug>/`.
2. Ensure all edits are committed & pushed safely via:

       ./scripts/super-docs.sh save "${PROJECT_SLUG}" "Update super-docs for ${PROJECT_SLUG}"

3. Confirm briefly to the Operator:
   - All `.md` files are live in `<roster>/super-docs/crews/${PROJECT_SLUG}/` and visible as hover-preview chips on CC Dispatch.
   - If all 4 core direction docs are complete, confirm `${PROJECT_SLUG}` is ready to assign a Super (*"Super, take the lead on `${PROJECT_SLUG}`."*).
