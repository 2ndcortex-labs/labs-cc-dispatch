---
name: cc-super-manifesto
description: Voice-interactive grilling skill to create or sharpen a crew's constitutional northstar.md and manifesto.md inside <roster>/super-docs/crews/<slug>/. Use when establishing enduring purpose, North Star outcomes, non-goals, craft convictions, ranked trade-offs, and red lines for a Roadwork or Utility crew.
---

# Skill: Super Manifesto & North Star (`cc-super-manifesto`)

Create and evolve the two root-level **constitutional documents** (`northstar.md` and `manifesto.md`) for an isolated Crew in **`<roster>/super-docs/crews/<slug>/`**. Together, these documents hold both the Operator and every ephemeral **Super** shift to a shared strategic purpose and craft philosophy across initial creation and long-term maintenance of the work product.

> **Always read and follow** `../cc-super-docs/references/voice-grill-protocol.md` for the 1-question-per-turn, voice-interactive grilling cadence.

---

## When to Use

- A new Crew (`Roadwork` or `Utility`) has been provisioned and needs enduring strategic direction before writing `BRIEF.md`, `PLAYBOOK_local.md`, or assigning a Super.
- An existing Crew's `northstar.md` or `manifesto.md` is still a placeholder stub, feels generic/platitudinal, or needs sharpening to stop scope drift and quality erosion during maintenance.
- Invoked directly by the Operator or routed as **Stage 1** from `cc-super-docs`.

---

## Core Boundaries (Non-Negotiable)

1. **Canonical `super-docs` location:** Write strictly to `$(./scripts/super-docs.sh path <slug>)/northstar.md` and `$(./scripts/super-docs.sh path <slug>)/manifesto.md` inside `<roster>/super-docs/crews/<slug>/`. Never write into the Crew's `/workspace`, `corhub/nexus/`, `shared/`, or another crew's folder.
2. **Strict separation from Claude Code:** Claude Code inside the Crew never reads `super-docs`. These files shape the **Super's** judgment so the Super steers Claude Code in natural Operator voice without ever naming `super-docs`, `northstar.md`, or `manifesto.md`.
3. **Environment vs. work-product separation:** The execution environment is an isolated Claude Code Crew led by an Operator and Super, but the **work product itself** can be anything (software, documentation, creative production, research, or operations). Adapt language to the actual work product rather than assuming software engineering jargon.
4. **High-level durability across creation and maintenance:** Keep both files above transient implementation details, stacks, or release milestones. Statements must outlive individual iterations yet be sharp enough that a Super weighing a spec, plan, build, or maintenance change can tell immediately whether the choice honors or violates them.
5. **Zero downstream document coupling:** Never name, index, prescribe, or define downstream artifacts inside either file (do **not** reference `BRIEF.md`, `PLAYBOOK_local.md`, `HANDOFF.md`, `CLAUDE.md`, PRDs, Roadwork Registers, architecture docs, or directory layouts).
6. **Zero enforcement or policing mechanics:** Never put procedural policing, approval gates, lifecycle tags (`DRAFT`/`FROZEN`), escalation commands, or agent-routing instructions (*"Supers must read X before Y"*) into `northstar.md` or `manifesto.md`. Enforcement belongs externally in `PLAYBOOK_local.md` and the Super's own discipline; these two files state pure, declarative truth about **purpose** (`northstar.md`) and **philosophy** (`manifesto.md`).

---

## Steps

### 1. Inspect Context First
1. Resolve `<slug>` (run `./scripts/roster-discover.sh` if omitted) and hydrate existing docs:

       ./scripts/super-docs.sh hydrate "${PROJECT_SLUG}" --no-live
       DOCS_DIR="$(./scripts/super-docs.sh path "${PROJECT_SLUG}")"

2. If `crews/<slug>/` is missing, scaffold it first (`./scripts/super-docs.sh scaffold "${PROJECT_SLUG}" --no-push`).
3. Read any existing `northstar.md`, `manifesto.md`, `BRIEF.md`, `notes/**`, and any Operator notes pasted into chat so the interview builds on known facts rather than asking the Operator to repeat themselves.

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

    ./scripts/super-docs.sh save "${PROJECT_SLUG}" "Author northstar.md and manifesto.md"

If invoked standalone, offer to proceed next to **`cc-super-brief`** (`BRIEF.md`).

---

## Gotchas
- **Writing platitudes instead of trade-offs:** *"Write clean, high-quality work"* gives a Super zero leverage during a tough call. Frame manifesto stances around real tensions where both sides sound reasonable (*Explicitness over brevity*, *Zero-dependency longevity over rapid third-party scaffolding*).
- **Leaking operational rules into `manifesto.md`:** Shell commands, git workflows, escalation triggers, or Roadwork lifecycle gates belong in `PLAYBOOK_local.md` — never in `manifesto.md`.
- **Letting `northstar.md` turn into a roadmap:** Milestones and sprint phases go stale quickly. Anchor `northstar.md` on the enduring problem, value exchange, North Star signal, and non-goals so it stays true across the full lifespan of the work product.
