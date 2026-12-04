---
name: cc-super-playbook
description: Voice-interactive grilling skill to create or revise a crew's PLAYBOOK_local.md inside <roster>/super-docs/projects/<project>/crews/<crew-slug>/ (or standalone crews/<slug>/). Captures Super-only overrides to shared/PLAYBOOK.md — Super autonomy vs Operator escalation, verification & visual preview gates, Roadwork vs Utility workflow alignment, and Dispatch work-order pacing.
---

# Skill: Super Local Playbook (`cc-super-playbook`)

Create and evolve **`PLAYBOOK_local.md`** inside **`<roster>/super-docs/projects/<project>/crews/<crew-slug>/`** (or standalone `crews/<slug>/`). While `northstar.md`, `manifesto.md`, and `geometry.md` govern the Project, `charter.md` governs the Build System, and `BRIEF.md` captures live operational facts, `PLAYBOOK_local.md` defines **how an ephemeral Super governs this specific Crew** — extending or overriding `shared/PLAYBOOK.md` where this Crew needs tighter gates, higher autonomy, or custom verification. *(Claude Code never reads `PLAYBOOK_local.md`.)*

> **Always read and follow** `../cc-super-docs/references/voice-grill-protocol.md` for the 1-question-per-turn, voice-interactive grilling cadence.

---

## When to Use

- Immediately after `cc-super-brief` (**Stage 4** of `cc-super-docs`) once `northstar.md`, `manifesto.md`, `geometry.md`, `charter.md`, and `BRIEF.md` are settled.
- Whenever a Super escalates too often, takes too much autonomy without asking, misses a crew-specific test/preview gate, or needs updated Roadwork/Utility operating rules.
- Invoked directly by the Operator to configure or tune `PLAYBOOK_local.md` for `<crew-slug>`.

---

## Core Boundaries (Non-Negotiable)

1. **Canonical `super-docs` location:** Write strictly to `$(./scripts/super-docs.sh [--project <project>] path <crew-slug>)/PLAYBOOK_local.md`. Never edit `shared/PLAYBOOK.md`, the Crew's `/workspace`, `corhub/nexus/`, or another crew's folder.
2. **Delta-only against `shared/PLAYBOOK.md`:** Read `shared/PLAYBOOK.md` first. Never copy-paste roster-wide defaults into `PLAYBOOK_local.md` — only record **overrides, tightenings, or crew-specific additions**. If a section cleanly inherits `shared/PLAYBOOK.md`, say *"Inherits `shared/PLAYBOOK.md`"* in one line.
3. **System invariants are non-overridable:** `PLAYBOOK_local.md` can never weaken platform rules (strict Operator persona, never revealing `super-docs`/`cc-super`/`northstar.md`/`manifesto.md`/`geometry.md` to Claude Code, immediate stand-down on Operator Pause / exit `42` / HTTP `423`, zero secrets in git, never writing into `/workspace/corhub/nexus/` directly).
4. **Actionable triggers over vague advice:** Every escalation or verification rule must specify an **observable trigger** and the **exact action** (*"Pause via `request-feedback.sh` with preview link before merging any schema change"* — never *"Be careful with important changes"*).
5. **Explicit Roadwork vs. Utility alignment:** Tailor rules to the Crew's actual runtime (`Roadwork` [`corhub`] vs `Utility` [`bare`]).

---

## Steps

### 1. Inspect Context First
1. Resolve `<project>` (if part of a multi-crew project) and `<crew-slug>`, then hydrate full context:

       ./scripts/super-docs.sh [--project "${PROJECT_SLUG}"] hydrate "${CREW_SLUG}"
       DOCS_DIR="$(./scripts/super-docs.sh [--project "${PROJECT_SLUG}"] path "${CREW_SLUG}")"

2. Read `shared/PLAYBOOK.md`, project `northstar.md`/`manifesto.md`/`geometry.md`, crew `charter.md`, `BRIEF.md`, existing `PLAYBOOK_local.md`, and live crew billing/flavor from `./scripts/roster-discover.sh --json` (best-effort).
3. Identify any natural friction points from `charter.md` and `BRIEF.md` (e.g., live production surfaces, Roadwork Target Repos, metered API/OpenRouter billing, visual UI deliverables) so your questions start sharp and concrete.

### 2. Run the Voice-Interactive Grilling Interview
Follow `../cc-super-docs/references/voice-grill-protocol.md` strictly (**one focused question per turn**, 2–4 spoken sentences, concrete default/hypothesis based on `shared/PLAYBOOK.md` + `BRIEF.md`, no walls of text, no premature drafts).

Walk the decision tree in dependency order:

#### Branch A — Autonomy vs. Escalation (`request-feedback.sh`)
- **Autonomous Zone:** What changes can the Super direct, verify, and accept without interrupting the Operator? (e.g., internal refactors, unit tests, local commits, preview builds).
- **Mandatory Escalation Gates:** Beyond `shared/PLAYBOOK.md`'s defaults, what specific actions MUST pause for Operator ruling via `request-feedback.sh`? (e.g., pushing to Target Repo remotes, opening/merging PRs, deploying to staging/prod, adding dependencies, database migrations, changing copy/pricing, touching auth/billing).
- **Failure / Retry Ceiling:** Confirm or override the default *"2 failed attempts on the same root cause → escalate"* rule.

#### Branch B — Verification, Visual Review & Crew-Type Mechanics
- **Required Proof of Done:** What exact checks, test suites, builds, or linters must Claude Code prove before the Super accepts a deliverable?
- **Visual Preview Gate (`/workspace/preview/` & Live App):** Should the Super require Claude Code to publish HTML mockups, reports, diagrams, screenshots, or a running dev server (`3000`/`5173`/`4321`/`8000`) to `https://<slug>-preview.<domain>` and attach the preview link in `request-feedback.sh` / Dispatch progress updates before closing UI or doc tasks?
- **Roadwork vs. Utility Workflow Rules:**
  - *If **Roadwork** (`corhub`):* Confirm or override `shared/PLAYBOOK.md`'s 3 default Operator checkpoints (**before Atlas `activate`**, **after `/roadwork-destination <atlas> propose`**, and **before Target Repo push**), plus whether to add a check-in after `/roadwork-specplan` before authorizing `/roadwork-make`, and any `/roadwork-config` overrides (`guidebook-templates`, `standards-folders`, `subagent-<worker>` models).
  - *If **Utility** (`bare`):* Confirm commit/branch conventions, workspace cleanup expectations, and lightweight milestone check-ins.

#### Branch C — Dispatch Work Orders, Cadence & Cost/Context Hygiene
- **Work-Order Auto-Claim Overrides:** Keep `shared/PLAYBOOK.md` defaults (auto-claim `P0`/`P1` and unambiguous `P2`/`P3`), or require Operator pre-approval before claiming new Dispatch orders?
- **Progress Update Cadence:** Inherit `shared/PLAYBOOK.md` (on claim, stage transitions, 15m heartbeat, mandatory end-of-shift) or tighten/loosen it?
- **Budget, Pacing & Context Rules:** Any crew-specific model/effort preferences, `/autocompact` threshold, or USD/turn ceiling (especially important if the Crew runs on metered Anthropic API or OpenRouter billing)?

Give a brief **spoken recap checkpoint** summarizing all crew-specific overrides and get explicit confirmation before writing.

### 3. Draft `PLAYBOOK_local.md`
Write crisp, scannable, delta-only operational rules into `"${DOCS_DIR}/PLAYBOOK_local.md"`:

- **Inheritance Header:** Clear statement that this file extends/overrides `shared/PLAYBOOK.md` for `<slug>` only (and never weakens system invariants).
- **Autonomy & Escalation Boundaries:** Explicit **Autonomous** vs. **Must Escalate (`request-feedback.sh`)** lists.
- **Verification & Visual Preview Gates:** Concrete test/build checks and `/workspace/preview/` review rules.
- **Crew Workflow Rules (`Roadwork` or `Utility`):** Stage check-ins, branch/push policy, and repo discipline.
- **Dispatch Work Orders, Progress & Pacing Overrides:** Only deviations from `shared/PLAYBOOK.md` (plus any API/OpenRouter cost guardrails).

### 4. Verify & Save
Audit `"${DOCS_DIR}/PLAYBOOK_local.md"` before saving:
- **Strictly delta-only:** Does not duplicate `shared/PLAYBOOK.md` boilerplate.
- **Observable & unambiguous:** Every rule has a concrete trigger and action (zero vague "be careful" filler).
- **Zero invariant conflicts:** Never weakens Operator Persona, Operator Pause (`42`/`423`), or secret hygiene.
- **Matches Crew Type (`Roadwork` vs `Utility`) and `BRIEF.md`.**
- **Zero secrets.**

Commit and push safely:

    ./scripts/super-docs.sh [--project "${PROJECT_SLUG}"] save "${CREW_SLUG}" "Author PLAYBOOK_local.md"

Confirm to the Operator that all core direction docs (`northstar.md`, `manifesto.md`, `geometry.md`, `charter.md`, `BRIEF.md`, `PLAYBOOK_local.md`) are checked, whether `charter.md` is ready to be seeded (`nexus/roadwork/charter.md` on Roadwork or `/workspace/charter.md` on Utility), and whether `<crew-slug>` is ready to assign a Super (*"Super, take the lead on `<crew-slug>`."*).

---

## Gotchas
- **Re-copying `shared/PLAYBOOK.md`:** Duplicating roster defaults makes future roster updates drift. Only write what is unique to `<slug>`.
- **Forgetting Target Repo push authority on Roadwork crews:** Inside `corhub`, Claude Code refuses to push Target Repos without explicit Operator instruction — state clearly in `PLAYBOOK_local.md` whether the Super may authorize pushes (and to which branch) or must escalate to the human Operator first.
- **Skipping visual preview rules on UI/report crews:** If the work product is visual, explicitly requiring `/workspace/preview/` or a live dev server review catches taste mismatches before work is marked complete.
