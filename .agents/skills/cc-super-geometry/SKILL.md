---
name: cc-super-geometry
description: Voice-interactive grilling skill to create or revise a project's geometry.md inside <roster>/super-docs/projects/<project>/. Breaks a project into independent planes (= separate Crews), defining ownership boundaries, inter-plane contracts, Crew Types (Roadwork vs Utility), and each plane's concrete tech stack (which is reprised in each crew's charter.md).
---

# Skill: Project Geometry & Plane Breakdown (`cc-super-geometry`)

Create and evolve **`geometry.md`** inside **`<roster>/super-docs/projects/<project>/`**. Flowing directly out of the project's constitutional `northstar.md` and `manifesto.md`, `geometry.md` decomposes the project into **separate execution planes (= separate Crews)** — defining what each plane owns, how planes interface, whether each crew is `Roadwork` or `Utility`, and **each plane's concrete tech stack** (which `cc-super-charter` reprises into that individual crew's `charter.md`).

> **Always read and follow** `../cc-super-docs/references/voice-grill-protocol.md` for the 1-question-per-turn, voice-interactive grilling cadence.

---

## When to Use

- Immediately after `cc-super-manifesto` (**Stage 1b** of `cc-super-docs`) whenever a project spans multiple planes / crews (or even a single crew under `projects/<project>/` whose tech stack and boundaries should be locked explicitly before compiling `charter.md`).
- Whenever a new plane/crew is added, a boundary shifts between sibling crews, or a plane's tech stack changes.
- Invoked directly by the Operator for `<project>`.

---

## Core Boundaries (Non-Negotiable)

1. **Canonical project location:** Write strictly to `$(./scripts/super-docs.sh project-path <project>)/geometry.md` inside `<roster>/super-docs/projects/<project>/`. Never write into any Crew's `/workspace`, `corhub/nexus/`, `shared/`, or inside `crews/<slug>/`.
2. **Super + Operator only (never shown to Crews):** No Crew ever sees `geometry.md` directly. Each individual crew receives only its own distilled slice (plane scope, external contracts, and reprised tech stack) compiled into its `charter.md` via `cc-super-charter`.
3. **Every plane maps cleanly to one Crew:** Every plane section defines a concrete `<crew-slug>`, its Crew Type (`Roadwork` [`corhub`] vs `Utility` [`bare`]), crisp ownership vs. off-limits boundaries, and its complete **Tech Stack**.
4. **Aligned with `northstar.md` & `manifesto.md`:** Tech stack choices and plane boundaries must honor the trade-offs and red lines established in `manifesto.md` (if a proposed stack violates a manifesto conviction, flag the tension explicitly!).
5. **Zero Super policing or secrets:** Do not put Dispatch auto-claim rules, escalation mechanics (`PLAYBOOK_local.md`), or secret values into `geometry.md`.

---

## Steps

### 1. Inspect Project Context First
1. Resolve `<project>` and hydrate existing project docs:

       ./scripts/super-docs.sh project-hydrate "${PROJECT_SLUG}"
       PROJ_DIR="$(./scripts/super-docs.sh project-path "${PROJECT_SLUG}")"

2. If `projects/<project>/` does not exist yet, scaffold it (`./scripts/super-docs.sh project-scaffold "${PROJECT_SLUG}" --no-push`).
3. Read `northstar.md`, `manifesto.md`, any existing `geometry.md`, and list any existing crews under `projects/<project>/crews/`.
4. If `northstar.md` or `manifesto.md` are still empty stubs, briefly ask whether the Operator wants to run `cc-super-manifesto` first (recommended) or proceed directly into `geometry.md`.

### 2. Run the Voice-Interactive Grilling Interview
Follow `../cc-super-docs/references/voice-grill-protocol.md` strictly (**one focused question per turn**, 2–4 spoken sentences, concrete hypothesis/default grounded in `northstar.md` + `manifesto.md`, no premature drafts).

Walk the decision tree in dependency order:

#### Branch A — Plane Decomposition, Crew Type & Ownership
- **Plane Split:** Based on `northstar.md`, propose the cleanest split into independent planes (= Crews) — e.g., frontend/app plane, API/backend plane, data/infra plane, docs/ops plane — with kebab-case `<crew-slug>` names.
- **Mandatory Crew Type per Plane (`Roadwork` vs. `Utility`):** Explicitly lock the Crew Type for **every single plane** (never leave undecided — `geometry.md` is the authoritative source of truth for provisioning `+ New Crew`, Charter seeding path, `BRIEF.md`, and `PLAYBOOK_local.md`):
  - **`Roadwork` (`corhub`):** Use for structured, multi-item software/product/spec-driven planes that benefit from the Roadwork register (`nexus-<slug>`), Target/Reference repo discipline, and staged `intentify` → `specplan` → `make` → `verify-and-archive` execution.
  - **`Utility` (`bare`):** Use for lightweight operational, research, content, scripting, or ad-hoc helper planes working directly in `/workspace` without Roadwork register ceremony.
- **Ownership & Anti-Overlap:** For each plane, clarify the exact line between what it exclusively owns and what belongs to sibling planes (preventing two crews from editing the same responsibility or repo).

#### Branch B — Per-Plane Tech Stack (One Plane at a Time)
For each plane, lock in its concrete **Tech Stack** (offering a sharp default aligned with `manifesto.md` trade-offs):
- Language & runtime
- Primary frameworks & core libraries
- Data / persistence / storage layer (if any)
- Hosting / deployment surface
- Build, lint, test, and preview toolchain
- Explicitly call out any **banned/rejected stack defaults** that follow from `manifesto.md`.

#### Branch C — Inter-Plane Contracts & Sequencing
- **Contracts & Boundaries:** How do sibling planes exchange data or artifacts (HTTP/REST/RPC schemas, event topics, shared packages, static assets), and which plane is the authoritative owner of each contract?
- **Bootstrapping Order & Shared Invariants:** Does one plane need to stand up before another (e.g., schema/API before UI), and are there shared cross-plane invariants (auth format, error contract, design tokens, version discipline)?

Give a brief **spoken recap checkpoint** listing all planes, crew slugs, Crew Types, tech stacks, and boundaries, and get explicit confirmation before writing.

### 3. Draft `geometry.md`
Write crisp, scannable Markdown into `"${PROJ_DIR}/geometry.md"`:

- **Plane Map Overview:** Summary table (`Plane / Crew Slug`, `Crew Type` [`Roadwork` or `Utility`], `Primary Ownership`, `Interfaces With`).
- **One Dedicated Section per Plane (`## Plane: <crew-slug>`):**
  - **Crew Type:** Exactly `Roadwork` (`corhub`) **or** `Utility` (`bare`) + 1-line rationale
  - **Owned Responsibility**
  - **Explicitly Off-Limits** (sibling planes' territory)
  - **Tech Stack** (structured bullets ready for `cc-super-charter` to reprise verbatim/cleanly)
  - **Contracts & Interfaces** (authoritative owner vs. consumer)
- **Cross-Plane Sequencing & Shared Invariants**

### 4. Verify & Save
Audit `"${PROJ_DIR}/geometry.md"` before saving:
- **Explicit Crew Type per plane:** Every plane in both the Plane Map Overview table and its `## Plane: <crew-slug>` section specifies an unambiguous **`Roadwork`** or **`Utility`** Crew Type (never blank or `Roadwork / Utility`) with a brief rationale.
- **Zero overlap:** No two planes claim ownership of the same codebase or surface without an explicit owner/consumer split.
- **Complete tech stacks:** Every plane section contains a clear, actionable tech stack ready to be reprised in its `charter.md`.
- **Manifesto-aligned:** Every stack choice honors `manifesto.md` trade-offs and red lines.
- **Zero secrets, zero Super policing.**

Commit and push safely:

    ./scripts/super-docs.sh project-save "${PROJECT_SLUG}" "Author geometry.md"

Offer to scaffold each plane's crew folder (`./scripts/super-docs.sh --project "${PROJECT_SLUG}" scaffold <crew-slug>`) and proceed to **`cc-super-charter`** for the first crew.

---

## Gotchas
- **Over-fragmenting into tiny planes:** Only split into a separate Crew when a plane has genuinely separable ownership, cadence, or tech stack. Too many tiny crews create cross-plane coordination tax for the Super.
- **Vague "TBD" tech stacks:** If a crew is genuinely greenfield and should choose its own stack, state the explicit constraints/bounds rather than leaving the Tech Stack section blank, because `cc-super-charter` reprises this section into the Crew's mandate.
- **Forgetting Super-side context updates on geometry edits:** When revising an existing `geometry.md` after crews are already running, do NOT silently overwrite active crews' `charter.md` files — update each affected crew's Super-side `BRIEF.md` / `DECISIONS.md` so the Super steers them with the new boundary or contract.
