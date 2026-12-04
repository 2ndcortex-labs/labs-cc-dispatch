---
name: cc-super-charter
description: Voice-interactive compiler & grilling skill to create a crew's self-contained charter.md inside <roster>/super-docs/projects/<project>/crews/<crew-slug>/ (or standalone crews/<slug>/). Compiles project northstar.md, manifesto.md, and that crew's plane/tech stack from geometry.md into a membrane-pure Build-System contract seeded into nexus/roadwork/charter.md (Roadwork) or /workspace/charter.md (Utility).
---

# Skill: Crew Charter Compiler (`cc-super-charter`)

Compile and refine a **self-contained operational contract (`charter.md`)** for an individual Crew inside **`<roster>/super-docs/projects/<project>/crews/<crew-slug>/`** (or standalone `crews/<slug>/`).

In our Two-System Orchestration model, **`charter.md` is the Transition Layer**:
- **Orchestration System (Super + Operator only):** Holds `northstar.md`, `manifesto.md`, `geometry.md`, and each crew's Super-side context (`BRIEF.md`, `PLAYBOOK_local.md`, `HANDOFF.md`, `DECISIONS.md`).
- **Transition Layer (`charter.md`):** Compiles the distilled essence of `northstar.md` and `manifesto.md` — **plus this crew's plane scope and reprised tech stack from `geometry.md`** — into a single, concrete, enforceable operational contract.
- **Build System (Crew / Claude Code):** Receives **only** `charter.md` and NEVER sees `northstar.md`, `manifesto.md`, `geometry.md`, or `super-docs`. Equally relevant to both **`Roadwork`** (`corhub`) and **`Utility`** (`bare`) crews.

> **Always read and follow** `../cc-super-docs/references/voice-grill-protocol.md` for the 1-question-per-turn, voice-interactive grilling cadence.

---

## When to Use

- After `cc-super-manifesto` + `cc-super-geometry` when standing up a new Crew (`Roadwork` or `Utility`) so the Build System wakes up with a sharp, bounded mandate and its exact tech stack.
- For a standalone single-crew `Utility` project directly after `cc-super-manifesto`.
- Invoked directly by the Operator or routed as **Stage 2** from `cc-super-docs`.

> **Drift / Evolution Rule:** When `northstar.md`, `manifesto.md`, or `geometry.md` change later while a Crew is already running, do **not** automatically overwrite the Crew's seeded `charter.md`. Instead, update the **Super-side per-crew context** (`BRIEF.md` / `DECISIONS.md` / `notes/`) so the Super steers the Crew with the updated context. Only re-run `cc-super-charter` when the Operator explicitly decides to issue a revised Charter.

---

## Core Boundaries (Non-Negotiable)

1. **Canonical `super-docs` location:** Write strictly to `$(./scripts/super-docs.sh [--project <project>] path <crew-slug>)/charter.md`. Never write directly into the Crew's `/workspace` or `corhub/nexus/` via `/files` during authoring.
2. **Completely self-contained for a blind Build System:** The Build System will never read `northstar.md`, `manifesto.md`, or `geometry.md`. `charter.md` must carry over the full practical essence of mission, non-goals, craft trade-offs, red lines, plane boundaries, and **reprised tech stack** so the document stands 100% on its own.
3. **Strict Membrane Purity (zero upstream or Super leaks):** `charter.md` must **NEVER** mention `northstar.md`, `manifesto.md`, `geometry.md`, `super-docs`, `PLAYBOOK_local.md`, `HANDOFF.md`, `Super`, `Superintendent`, `cc-super`, or `cc-dispatch`. It reads strictly as the Operator's authoritative project charter for the Build System.
4. **Concrete & enforceable (unlike `northstar.md`/`manifesto.md`):** Where `northstar.md` and `manifesto.md` are timeless and free of enforcement mechanics, `charter.md` deliberately translates them into **concrete purpose, scope boundaries, tech stack, governance, enforceable rules, and workflow mechanics** for the Build System to follow.
5. **Respect Build-System native mechanics:**
   - For **`Roadwork` (`corhub`)** crews, do not contradict `corhub/CLAUDE.md` or `roadwork-constitution.md` (e.g., git/nexus-git mechanics or Roadwork lifecycle law); focus governance & workflow rules on product scope, craft gates, quality verification, and Operator checkpoints.
   - For **`Utility` (`bare`)** crews, state concrete workspace hygiene, commit/branch, and checkpoint rules directly.
6. **Zero secrets:** Never embed tokens, credentials, or private keys in `charter.md`.

---

## Steps

### 1. Inspect Upstream & Crew Context First
1. Resolve `<project>` (if part of a multi-crew project) and `<crew-slug>`, then hydrate:

       ./scripts/super-docs.sh [--project "${PROJECT_SLUG}"] hydrate "${CREW_SLUG}" --no-live
       CREW_DIR="$(./scripts/super-docs.sh [--project "${PROJECT_SLUG}"] path "${CREW_SLUG}")"

2. If the crew folder does not exist yet, scaffold it (`./scripts/super-docs.sh [--project "${PROJECT_SLUG}"] scaffold "${CREW_SLUG}" --no-push`).
3. Read in full:
   - Project `northstar.md`, `manifesto.md`, and **`geometry.md`** (locating the exact `## Plane: <crew-slug>` section — its authoritative **Crew Type** [`Roadwork` vs `Utility`], **Tech Stack**, and **Contracts & Interfaces**).
   - *(Or for a standalone flat Utility crew: `crews/<slug>/northstar.md` and `manifesto.md`.)*
   - Any existing `charter.md` or `BRIEF.md` in `"${CREW_DIR}"`.
4. Confirm you have enough upstream clarity to compile. If `northstar.md`, `manifesto.md`, or (for a multi-crew project) this crew's plane in `geometry.md` are missing or stubbed, offer to author them first via `cc-super-manifesto` / `cc-super-geometry`.

### 2. Compile First, Then Run a Short Targeted Voice Grill
Do **not** re-interview the Operator on things already settled in `northstar.md`, `manifesto.md`, and `geometry.md`. Follow `../cc-super-docs/references/voice-grill-protocol.md` (**one focused question per turn**, 2–4 spoken sentences, concrete proposed default) ONLY for the execution-layer gaps (typically 3–5 turns):

1. **Scope & Plane Boundary Tightening:** Confirm the compiled In-Scope mandate, Out-of-Scope non-goals, and external interface contracts for `<crew-slug>` (phrased purely as external system boundaries — no sibling-plane meta jargon).
2. **Tech Stack Reprise Confirmation:** Confirm the **Tech Stack** reprised from `geometry.md` (or lock it for a standalone Utility crew) — including any explicit "do not introduce" libraries/dependencies.
3. **Build-System Governance & Operator Checkpoints:** What decisions may the Build System make autonomously inside this plane, and what must pause for explicit Operator approval (e.g., schema/contract changes, new external dependencies, destructive changes, pushing Target Repo remotes, architectural shifts)?
4. **Core Enforceable Rules, Definition of Done & Workflow Mechanics:** Translate `manifesto.md`'s craft bar and red lines into verifiable engineering/production rules (required tests/builds/checks before claiming done, visual/artifact verification expectations, and non-negotiable red lines).

Give a brief **spoken recap checkpoint** confirming the compiled Charter's pillars and get explicit confirmation before writing.

### 3. Draft `charter.md`
Write crisp, authoritative, self-contained Markdown into `"${CREW_DIR}/charter.md"` (structured so both Utility workspaces and Roadwork's `/roadwork-charter` / `/roadwork-atlas` readers resolve every term cleanly by meaning):

1. **Scope (What Is In & What Is Out):**
   - **What is in:** What this Build System owns and delivers, plus authoritative external interfaces/contracts consumed or exposed.
   - **What is out:** Explicit exclusions, non-goals, and adjacent temptations never to absorb.
2. **Standing Constraints & Tech Stack:**
   - Clean, complete reprise of this plane's tech stack from `geometry.md` (language/runtime, frameworks, storage, hosting, build/test tooling, and explicitly disallowed dependencies/patterns).
   - Craft **X over Y** trade-offs, coherence standards, and non-negotiable red lines distilled from `manifesto.md`.
3. **How Success Is Seen & When It Ends:**
   - Observable outcomes, quality bar, Definition of Done checks, and completion/lifecycle horizon (distilled from `northstar.md`).
4. **Governance (Who Decides, Priority Ranking, Parties & Change Rule):**
   - **Who decides / Autonomous authority vs. Mandatory Operator checkpoints** (observable triggers requiring Operator approval).
   - **How work/destinations rank** when priorities compete, relevant parties, and the rule for changing this charter.
5. **Purpose:**
   - Crisp declarative statement of why this system exists and the value transformation it delivers.

### 4. Membrane Purity Audit & Save
Audit `"${CREW_DIR}/charter.md"` line-by-line before saving:
- **Membrane-pure (ZERO leaks):** Grep-verify zero occurrences of `northstar`, `manifesto`, `geometry`, `super-docs`, `PLAYBOOK`, `HANDOFF`, `cc-super`, `cc-dispatch`, or `Super` (as an agent role).
- **Self-contained:** A brand-new Claude Code session reading ONLY `charter.md` immediately understands purpose, scope, tech stack, trade-offs, governance, and rules without asking "where is doc X?".
- **Tech stack faithfully reprised:** Matches this crew's plane section in `geometry.md` with zero contradictions.
- **Crew-Type compatible:** Respects `corhub` / Roadwork law on Roadwork crews; cleanly actionable on Utility crews.
- **Zero secrets.**

Commit and push safely:

    ./scripts/super-docs.sh [--project "${PROJECT_SLUG}"] save "${CREW_SLUG}" "Author charter.md"

### 5. Build-System Seeding Handoff
State clearly how the Super (or Operator) seeds this compiled `charter.md` into the Crew's Build System:
- **🚧 Roadwork (`corhub`):** Send via Roadwork's native zero-interview receive command in **natural Operator voice** so **Fore** *(short for Foreman — the Claude Code session agent)* writes it verbatim to **`<root>/corhub/nexus/roadwork/charter.md`** and commits via `nexus-git` *(never write directly into `corhub/nexus/` via `/files`)*:
  ```text
  /roadwork-charter folder
  ## charter
  <verbatim charter.md content>
  ```
- **🔧 Utility (`bare`):** Seed into **`/workspace/charter.md`** and ensure `/workspace/CLAUDE.md` points to it so it persists across restarts and compactions.

If invoked standalone, offer to proceed next to **`cc-super-brief`** (`BRIEF.md` — the crew's Super-side live context) and **`cc-super-playbook`** (`PLAYBOOK_local.md`).

---

## Gotchas
- **Leaking Orchestration-System names:** Writing *"Per northstar.md..."* or *"Escalate to the Super..."* inside `charter.md` breaks the Two-System boundary. Rewrite as declarative truth and *"Escalate to the Operator..."*.
- **Dropping the tech stack:** Every crew in a multi-plane project needs its own stack reprised cleanly in `charter.md` so it never reaches for a sibling plane's tooling or invents an unapproved stack.
- **Confusing `charter.md` with `PLAYBOOK_local.md`:** `charter.md` tells **Claude Code (the Build System)** what to build and what rules it must follow. `PLAYBOOK_local.md` tells **the Super (the Orchestration Agent)** how to monitor Dispatch orders, escalate via `request-feedback.sh`, and govern the crew from above. Never mix the two.
