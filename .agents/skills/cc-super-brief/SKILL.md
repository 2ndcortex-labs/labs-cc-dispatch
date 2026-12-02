---
name: cc-super-brief
description: Voice-interactive grilling skill to create or revise a crew's BRIEF.md (and optional notes/*.md specs) inside <roster>/super-docs/crews/<slug>/. Captures concrete operational reality — Crew Type (Roadwork vs Utility), repositories, stack, environments, current horizon, and hard constraints — strictly separated from timeless manifesto philosophy and playbook policing.
---

# Skill: Super Project Brief (`cc-super-brief`)

Create and evolve **`BRIEF.md`** (and any focused reference specs under `notes/*.md`) inside **`<roster>/super-docs/crews/<slug>/`**. While `northstar.md` and `manifesto.md` hold timeless purpose and philosophy, `BRIEF.md` gives every ephemeral **Super** immediate concrete grounding on *what exists right now, where the code/work lives, what stack and environments are in play, and what the current horizon is*.

> **Always read and follow** `../cc-super-docs/references/voice-grill-protocol.md` for the 1-question-per-turn, voice-interactive grilling cadence.

---

## When to Use

- Immediately after `cc-super-manifesto` (Stage 2 of `cc-super-docs`) so concrete facts build cleanly on the resolved `northstar.md` and `manifesto.md`.
- Whenever a Crew's repositories, stack, environments, current phase, or external constraints change materially.
- Invoked directly by the Operator to scope or refresh `BRIEF.md` for `<slug>`.

---

## Core Boundaries (Non-Negotiable)

1. **Canonical `super-docs` location:** Write strictly to `$(./scripts/super-docs.sh path <slug>)/BRIEF.md` (and optional `notes/<topic>.md`) inside `<roster>/super-docs/crews/<slug>/`. Never write into the Crew's `/workspace`, `corhub/nexus/`, `shared/`, or another crew's folder.
2. **Concrete reality, not philosophy:** Do not restate `northstar.md` or `manifesto.md` prose. `BRIEF.md` holds concrete, verifiable operational facts (repos, URLs, stack, current phase, external constraints).
3. **Zero policing or escalation mechanics:** Do not put Super autonomy boundaries, approval gates, or reporting cadence rules into `BRIEF.md` — those belong in `PLAYBOOK_local.md` (Stage 3).
4. **Zero secrets:** Include only non-secret repository URLs, hostnames, environment names, and account/project labels. Never record PATs, API keys, passwords, cookies, or private credentials (`super-docs.sh save` enforces a secret guard).
5. **Adapt to Crew Type & domain:** Match the actual Crew Type (`Roadwork` [`corhub`] vs `Utility` [`bare`]) and actual work-product medium (software, docs, creative assets, research, or operations).

---

## Steps

### 1. Inspect Context First
1. Resolve `<slug>` and hydrate existing docs + live crew metadata:

       ./scripts/super-docs.sh hydrate "${PROJECT_SLUG}"
       DOCS_DIR="$(./scripts/super-docs.sh path "${PROJECT_SLUG}")"
       ./scripts/roster-discover.sh --json 2>/dev/null || true

2. Read `northstar.md`, `manifesto.md`, existing `BRIEF.md`, `notes/**`, and any active/queued Dispatch work orders so you already know the Crew Type (`Roadwork` vs `Utility`), billing mode, and any prior context before asking Question 1.
3. If `northstar.md` or `manifesto.md` are still empty stubs, briefly ask whether the Operator wants to run `cc-super-manifesto` first (recommended) or proceed straight into `BRIEF.md`.

### 2. Run the Voice-Interactive Grilling Interview
Follow `../cc-super-docs/references/voice-grill-protocol.md` strictly (**one focused question per turn**, 2–4 spoken sentences, concrete default/hypothesis, no walls of text, no premature drafts).

Walk the decision tree in dependency order, skipping anything already established on disk:

#### Branch A — Crew Identity & Repositories
- **Primary Deliverable / Work Product:** In one concrete sentence, what exact system, product, site, or body of work does this Crew own?
- **Crew Type & Repo Topology:**
  - For **Roadwork** crews: confirm `nexus-<slug>` repo URL, **Target Repo(s)** (read/write code/content repos), and **Reference Repo(s)** (read-only repos for consultation).
  - For **Utility** crews: confirm working directory conventions under `/workspace` and any git repos or external folders it operates on.

#### Branch B — Stack, Surfaces & Environments
- **Core Stack & Tooling:** Languages, frameworks, databases, hosting platforms, or creative/doc formats in use (or confirm greenfield if Claude Code should propose options within `manifesto.md` constraints).
- **Environments & Live Surfaces:** Non-secret URLs/labels for staging, production, preview (`https://<slug>-preview.<domain>`), and any live systems where mistakes have real-world blast radius.
- **Key External Dependencies:** Third-party APIs, services, data sources, or partner constraints this Crew depends on.

#### Branch C — Current Horizon, Constraints & Supporting Notes
- **Current Phase & Immediate Horizon:** Where things stand today (greenfield, MVP build, launch prep, steady-state maintenance) and the immediate concrete milestone or focus area.
- **Hard External Constraints:** Deadlines, budget/cost bounds, regulatory/security/brand limits, target browsers/devices, or fixed client commitments.
- **Optional Deep Specs (`notes/*.md`):** Ask if there are existing API specs, data models, wireframes, or domain glossaries worth capturing as focused `notes/<topic>.md` files (every `.md` file under `crews/<slug>/` appears as a hover-preview chip on CC Dispatch).

*(If the Operator mentions Super escalation rules, test gates, or work-order auto-claim rules during this interview, capture them mentally for Stage 3 `PLAYBOOK_local.md` — keep them out of `BRIEF.md`.)*

Give a brief **spoken recap checkpoint** and get explicit confirmation before writing.

### 3. Draft `BRIEF.md` (and Optional `notes/*.md`)
Write scannable, concrete Markdown into `"${DOCS_DIR}/BRIEF.md"`:

- **Overview:** Crew slug, Crew Type (`Roadwork` or `Utility`), one-line primary purpose, current phase.
- **Repositories & Workspace Topology:** Exact repo list (`nexus-<slug>` if Roadwork, Target Repos, Reference Repos, or Utility `/workspace` layout) with clear read/write vs read-only roles.
- **Stack, Dependencies & Environments:** Concise bullet list of stack/medium, external services, and non-secret URLs/environments (flagging production / live surfaces clearly).
- **Current Horizon & Immediate Deliverables:** What the Crew is focused on right now (updated cleanly as phases evolve).
- **Hard External Constraints:** Fixed boundaries imposed from outside (deadlines, compliance, compatibility, external limits).

### 4. Verify & Save
Audit `"${DOCS_DIR}/BRIEF.md"` before saving:
- **Concrete & scannable:** An ephemeral Super can orient in under 20 seconds on Turn 1.
- **Consistent with `northstar.md` & `manifesto.md`:** Zero contradictions; zero redundant philosophical essays.
- **Zero policing prose:** No Super escalation rules, approval workflows, or Dispatch cadence rules (those go in `PLAYBOOK_local.md`).
- **Zero secrets:** Verified no tokens, passwords, or private keys.

Commit and push safely:

    ./scripts/super-docs.sh save "${PROJECT_SLUG}" "Author BRIEF.md"

If invoked standalone, offer to proceed next to **`cc-super-playbook`** (`PLAYBOOK_local.md`).

---

## Gotchas
- **Stuffing escalation rules into `BRIEF.md`:** *"Always ask before pushing to main"* is a Super operating rule (`PLAYBOOK_local.md`), not a project brief fact. Keep `BRIEF.md` factual and crisp.
- **Stale micro-tasks in `BRIEF.md`:** Individual tasks belong in the **CC Dispatch Orderbook** (`+ Work`), and shift-by-shift state belongs in `HANDOFF.md`. Keep `BRIEF.md` at the phase/milestone level so it doesn't rot every afternoon.
- **Forgetting Crew Type differences:** A **Roadwork** crew has `nexus-<slug>` (Claude-owned, Super never edits directly) plus Target/Reference repos; a **Utility** crew works directly in `/workspace`. Make the topology explicit.
