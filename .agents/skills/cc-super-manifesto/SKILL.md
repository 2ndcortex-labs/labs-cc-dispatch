---
name: cc-super-manifesto
description: Voice-interactive grilling skill to create or sharpen a project's constitutional northstar.md and manifesto.md inside <roster>/super-docs/projects/<project>/ (or standalone crews/<slug>/). Use when establishing enduring purpose, North Star outcomes, non-goals, craft convictions, ranked trade-offs, and red lines before defining geometry.md or crew charters.
---

# Skill: Super Manifesto & North Star (`cc-super-manifesto`)

Create and evolve the two root-level **constitutional documents** (`northstar.md` and `manifesto.md`) inside **`<roster>/super-docs/projects/<project>/`** (for multi-crew projects — the default) or **`<roster>/super-docs/crews/<slug>/`** (for standalone 1-off Utility crews). Together, these documents hold both the Operator and every ephemeral **Super** shift to a shared strategic purpose and craft philosophy across initial creation and long-term maintenance of the work product.

> **Always read and follow** `../cc-super-docs/references/voice-grill-protocol.md` for the 1-question-per-turn, voice-interactive grilling cadence.

---

## When to Use

- A new **Project** (1 Super → N Crews) or standalone **Crew** needs enduring strategic direction before authoring `geometry.md`, crew `charter.md` files, `BRIEF.md`, or `PLAYBOOK_local.md`.
- An existing `northstar.md` or `manifesto.md` is still a placeholder stub, feels generic/platitudinal, or needs sharpening to stop scope drift and quality erosion during maintenance.
- Invoked directly by the Operator or routed as **Stage 1a** from `cc-super-docs`.

---

## Core Boundaries (Non-Negotiable)

1. **Canonical `super-docs` location:** Write strictly to `$(./scripts/super-docs.sh project-path <project>)/{northstar,manifesto}.md` (multi-crew project) or `$(./scripts/super-docs.sh path <slug>)/{northstar,manifesto}.md` (standalone flat crew). Never write into any Crew's `/workspace`, `corhub/nexus/`, or `shared/`.
2. **Strict separation from Build Systems:** No Crew (Claude Code) ever reads `northstar.md` or `manifesto.md` directly. Their distilled essence crosses into each Crew solely via compiled `charter.md` (`cc-super-charter`), while the Super references `northstar.md` and `manifesto.md` in the background without ever naming them to Claude Code.
3. **Environment vs. work-product separation:** The execution environment is an isolated Claude Code Crew (or multi-crew Project) led by an Operator and Super, but the **work product itself** can be anything (software, documentation, creative production, research, or operations). Adapt language to the actual work product rather than assuming software engineering jargon.
4. **High-level durability across creation and maintenance:** Keep both files above transient implementation details, tech stacks, or release milestones. Statements must outlive individual iterations yet be sharp enough that a Super weighing a spec, plan, build, or maintenance change can tell immediately whether the choice honors or violates them.
5. **Zero downstream document coupling:** Never name, index, prescribe, or define downstream artifacts inside either file (do **not** reference `geometry.md`, `charter.md`, `BRIEF.md`, `PLAYBOOK_local.md`, `HANDOFF.md`, `CLAUDE.md`, PRDs, Roadwork Registers, architecture docs, or directory layouts).
6. **Zero enforcement or policing mechanics:** Never put procedural policing, approval gates, lifecycle tags (`DRAFT`/`FROZEN`), escalation commands, or agent-routing instructions (*"Supers must read X before Y"*) into `northstar.md` or `manifesto.md`. Enforcement belongs externally in `charter.md` (for Crews) and `PLAYBOOK_local.md` (for Supers); these two files state pure, declarative truth about **purpose** (`northstar.md`) and **philosophy** (`manifesto.md`).

---

## Steps

### 1. Inspect Context First
1. Determine whether this is a **Project** (`projects/<project>/`, recommended for any multi-plane work) or a **standalone Crew** (`crews/<slug>/`), and hydrate existing docs:

       # Project tier (default):
       ./scripts/super-docs.sh project-hydrate "${PROJECT_SLUG}"
       DOCS_DIR="$(./scripts/super-docs.sh project-path "${PROJECT_SLUG}")"
       [ -d "${DOCS_DIR}" ] || ./scripts/super-docs.sh project-scaffold "${PROJECT_SLUG}" --no-push

       # Standalone single-crew fallback:
       # ./scripts/super-docs.sh hydrate "${CREW_SLUG}" --no-live
       # DOCS_DIR="$(./scripts/super-docs.sh path "${CREW_SLUG}")"

2. Read any existing `northstar.md`, `manifesto.md`, `geometry.md`, `BRIEF.md`, and any Operator notes pasted into chat so the interview builds on known facts rather than asking the Operator to repeat themselves.

### 2. Run the Voice-Interactive Grilling Interview
Follow `../cc-super-docs/references/voice-grill-protocol.md` strictly (**one focused question per turn**, 2–4 spoken sentences, concrete default/hypothesis, relentless Flip-Test pushback against platitudes, no premature drafts).

Walk the decision tree in dependency order:

#### Branch A — Strategic Purpose & Horizon (`northstar.md`)
- **Problem & Purpose:** What enduring problem, gap, or opportunity justifies creating and maintaining this work product?
- **Audience & Value Exchange:** Who consumes or depends on the work product, and how does it concretely improve their world?
- **North Star Signal:** What primary observable outcome proves the work product is succeeding — both at launch and months into maintenance — plus 2–3 supporting health signals?
- **Strategic Non-Goals:** What adjacent problems, audiences, or temptations are permanently outside this work product's mission (preventing maintenance scope creep)?

#### Branch B — Convictions, Craft Ethos & Trade-Offs (`manifesto.md`)
- **Core Beliefs & Rejected Defaults:** What conventional habits or industry defaults does this work product actively reject, and what convictions replace them?
- **Ranked Trade-Off Hierarchy:** When two genuinely good qualities collide during specing, building, or refactoring (e.g., simplicity vs. configurability, plain prose vs. exhaustive detail, durability vs. delivery speed, consistency vs. local optimization), which side wins?
- **Craft & Coherence Bar:** What high-level qualities of tone, rigor, structure, or integrity make the work product unmistakably cohesive across every iteration and maintenance pass?
- **Philosophical Red Lines:** What shortcuts, anti-patterns, or forms of decay are unacceptable under any deadline?

*(If the Operator mentions concrete repo URLs, tech stacks, or approval gates mid-interview, capture them mentally for Stage 2 `BRIEF.md` or Stage 3 `PLAYBOOK_local.md` — keep them out of `northstar.md` and `manifesto.md`.)*

Continue grilling until all high-impact ambiguities are resolved, give the brief **spoken recap checkpoint**, and get explicit confirmation before writing.

### 3. Draft `northstar.md` and `manifesto.md`
Write crisp, declarative prose into `"${DOCS_DIR}/northstar.md"` and `"${DOCS_DIR}/manifesto.md"`:

#### `northstar.md` *(Where the Work Product Goes & Why)*
- **Purpose & Problem Space:** The enduring tension, need, or opportunity the work product exists to resolve.
- **Audience & Value Delivered:** Who the work product serves and the concrete value transformation it provides.
- **North Star Outcome:** The primary gauge of real-world value and longevity, supported by 2–3 secondary health signals that remain relevant through ongoing maintenance.
- **Strategic Non-Goals:** Explicit mission boundaries defining what the work product will never become or absorb.

#### `manifesto.md` *(What We Believe & How We Judge Integrity)*
- **Foundational Convictions:** Opinionated declarations (*"We believe X, therefore the work product embodies Y"*) that anchor identity and taste.
- **Trade-Off Hierarchy:** Explicit **X over Y** priorities that resolve ambiguity whenever an Operator or Super faces competing choices during planning, creation, or maintenance.
- **Craft & Consistency Commitments:** High-level standards of coherence, clarity, structural integrity, and quality that every part of the work product embodies.
- **Red Lines & Anti-Patterns:** Forms of compromise, bloat, or technical/creative debt that are never introduced or tolerated.

### 4. Verify Constitutional Purity & Save
Audit both files against every check before saving:
- **Decoupled:** Zero mentions of downstream document types (`BRIEF.md`, `PLAYBOOK_local.md`, `CLAUDE.md`, PRDs, Registers), file registries, or folder structures.
- **Zero policing prose:** Zero reader instructions (*"Supers must..."*, *"Before editing..."*), sign-off gates, or status tags.
- **Flip-Test verified:** Every conviction and trade-off in `manifesto.md` takes a real stance — flipping it yields another reasonable alternative, never an absurd strawman like *"We value bad quality"*.
- **Maintenance-ready:** Both files govern ongoing revisions and maintenance entropy, not just a greenfield launch.
- **Domain-authentic:** Language matches the work product's actual medium rather than defaulting to software boilerplate.
- **Zero secrets:** No tokens, credentials, or private keys.

Commit and push safely:

    # Project tier:
    ./scripts/super-docs.sh project-save "${PROJECT_SLUG}" "Author northstar.md and manifesto.md"
    # Or standalone crew:
    # ./scripts/super-docs.sh save "${CREW_SLUG}" "Author northstar.md and manifesto.md"

If revising an existing project with active crews, remind the Operator to update each affected crew's Super-side context (`BRIEF.md` / `DECISIONS.md`) so active Supers steer with the new direction.

If invoked standalone for a new project, offer to proceed next to **`cc-super-geometry`** (`geometry.md` — plane split & per-plane tech stacks), or directly to **`cc-super-charter`** for a standalone single-crew Utility project.

---

## Gotchas
- **Writing platitudes instead of trade-offs:** *"Write clean, high-quality work"* gives a Super zero leverage during a tough call. Frame manifesto stances around real tensions where both sides sound reasonable (*Explicitness over brevity*, *Zero-dependency longevity over rapid third-party scaffolding*).
- **Leaking operational rules into `manifesto.md`:** Shell commands, git workflows, escalation triggers, or Roadwork lifecycle gates belong in `PLAYBOOK_local.md` — never in `manifesto.md`.
- **Letting `northstar.md` turn into a roadmap:** Milestones and sprint phases go stale quickly. Anchor `northstar.md` on the enduring problem, value exchange, North Star signal, and non-goals so it stays true across the full lifespan of the work product.
