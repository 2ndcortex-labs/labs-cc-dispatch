---
name: cc-super-docs
description: Formalized 2-tier voice-interactive router for creating, auditing, and updating super-docs in <roster>/super-docs. Orchestrates Project-level docs (cc-super-manifesto -> cc-super-geometry in projects/<project>/) and per-Crew docs (cc-super-charter -> cc-super-brief -> cc-super-playbook in projects/<project>/crews/<crew-slug>/ or standalone crews/<slug>/).
---

# Skill: Super Docs Router (`cc-super-docs`)

Use this skill inside a **Super session** (Antigravity or Codex running in `cc-super`) whenever:
- A new **Project** (1 Super → N Crews) needs its constitutional documents (`northstar.md`, `manifesto.md`, `geometry.md`) authored before splitting into Crews.
- A **Crew** (`Roadwork` or `Utility`) was provisioned via **`+ New Crew`** on CC Dispatch and needs its compiled `charter.md`, Super-side `BRIEF.md`, and `PLAYBOOK_local.md` created before assigning a Super.
- The Operator asks to *"set up super-docs"*, *"scope `<project>` or `<crew>`"*, *"grill me on `<project>`"*, or *"update the docs for `<crew>`"*.
- `super-docs.sh hydrate <slug>` reveals empty or placeholder stubs — **never start leading a crew until its core docs are completed.**

---

## 0. Two-System, Two-Tier Architecture

All Orchestration-System docs live in the roster's private **`<roster>/super-docs`** GitHub repo — strictly separate from every Crew's Build System (`/workspace` or `corhub/nexus/`):

```text
super-docs/
  shared/PLAYBOOK.md                       # Roster-wide Super defaults
  projects/<project>/                      # PROJECT TIER (Super + Operator only)
    northstar.md                           # Timeless mission, North Star signal, non-goals
    manifesto.md                           # Timeless craft philosophy, trade-offs, red lines
    geometry.md                            # Plane breakdown (= Crews), contracts & per-plane tech stacks
    crews/<crew-slug>/                     # CREW TIER (Separate Super-side folder per Crew)
      charter.md                           # Transition Layer: compiled Build-System contract
      BRIEF.md                             # Super-side per-crew live context (repos, envs, horizon, secret names)
      PLAYBOOK_local.md                    # Super-only local overrides to shared/PLAYBOOK.md
      HANDOFF.md                           # Per-crew shift handoff (Super-writable)
      DECISIONS.md                         # Per-crew rulings & gotchas (Super-writable)
      notes/                               # Per-crew deep specs (Super-writable)
  crews/<standalone-slug>/                 # Optional flat fallback for 1-off Utility crews
```

**Strict Membrane Rule:**
- **Only `charter.md`** crosses into the Build System — seeded at `<root>/corhub/nexus/roadwork/charter.md` (Roadwork, written by **Fore** — short for Foreman, the Claude Code session agent — via `nexus-git` on Operator instruction) or `/workspace/charter.md` (Utility).
- Claude Code inside a Crew **never sees** `northstar.md`, `manifesto.md`, `geometry.md`, `BRIEF.md`, `PLAYBOOK_local.md`, `HANDOFF.md`, or `super-docs`.
- **Upstream Evolution Rule:** When `northstar.md`, `manifesto.md`, or `geometry.md` evolve later, do **not** silently overwrite active crews' `charter.md` files — update each affected crew's **Super-side context** (`BRIEF.md` / `DECISIONS.md`) instead, and only recompile `charter.md` on explicit Operator request.

### The 5-Skill Voice-Interactive Pipeline (Strict Dependency Order)
Every skill follows `references/voice-grill-protocol.md` (1 sharp question per turn, 2–4 spoken sentences, concrete defaults, Flip-Test pushback):

| Tier & Stage | Skill | Produces | Audience |
|---|---|---|---|
| **Project 1a** | **`cc-super-manifesto`** | `northstar.md` + `manifesto.md` | Super + Operator only |
| **Project 1b** | **`cc-super-geometry`** | `geometry.md` *(planes = crews + per-plane tech stacks)* | Super + Operator only |
| **Crew 2** | **`cc-super-charter`** | `charter.md` *(compiled snapshot + reprised tech stack)* | **Seeded into Build System** (`nexus/roadwork/charter.md` or `/workspace/charter.md`) |
| **Crew 3** | **`cc-super-brief`** | `BRIEF.md` *(+ optional `notes/*.md`)* | Super + Operator only |
| **Crew 4** | **`cc-super-playbook`** | `PLAYBOOK_local.md` *(delta over `shared/PLAYBOOK.md`)* | Super + Operator only |

*(For a standalone 1-off Utility crew with no multi-plane project, you may skip `cc-super-geometry` and work under flat `crews/<slug>/`: `cc-super-manifesto` → `cc-super-charter` → `cc-super-brief` → `cc-super-playbook`.)*

---

## 1. Preflight, Hydrate & Audit Readiness

1. Load roster environment and confirm access (run `./scripts/super-preflight.sh` first if on a fresh machine):

       export PATH="/workspace/.onboarding/bin:${HOME}/.local/bin:${PATH}"
       source ./scripts/load-env.sh

2. Determine whether the Operator is setting up/updating a **Project** (`<project>`) or a specific **Crew** (`<crew-slug>`, optionally under `--project <project>`). Run `./scripts/roster-discover.sh` if the slug is unclear.
3. Hydrate existing docs from disk:
   - **Project tier:** `./scripts/super-docs.sh project-hydrate "${PROJECT_SLUG}"` (scaffold with `project-scaffold` if missing)
   - **Crew tier:** `./scripts/super-docs.sh [--project "${PROJECT_SLUG}"] hydrate "${CREW_SLUG}"` (scaffold with `scaffold` if missing)
4. Give the Operator a **brief spoken-friendly status check** (3–4 lines max) showing which stages are **done**, **stub/empty**, or **requested for revision**, and confirm starting with the earliest incomplete stage.

---

## 2. Execute Focused Grilling Skills in Order

Read `references/voice-grill-protocol.md` and run **only the needed stages** in dependency order:

- **Project Tier (`projects/<project>/`):**
  1. `../cc-super-manifesto/SKILL.md` → `northstar.md` + `manifesto.md`
  2. `../cc-super-geometry/SKILL.md` → `geometry.md`
- **Crew Tier (`projects/<project>/crews/<crew-slug>/` or `crews/<slug>/`):**
  3. `../cc-super-charter/SKILL.md` → `charter.md`
  4. `../cc-super-brief/SKILL.md` → `BRIEF.md` (+ optional `notes/*.md`)
  5. `../cc-super-playbook/SKILL.md` → `PLAYBOOK_local.md`

*(If the Operator asked to revise one specific doc — e.g., "compile the charter for `api-core`" or "update `geometry.md` for `acme`" — jump straight to that skill after reading its upstream dependencies.)*

---

## 3. Cross-Document Consistency & Membrane Audit

Once the requested stages are written:
1. Verify across all touched files:
   - **Constitutional purity:** `northstar.md` & `manifesto.md` contain zero downstream doc references, zero tech stack details, and zero policing prose.
   - **Geometry alignment:** Every plane in `geometry.md` has crisp ownership boundaries and a complete tech stack faithfully reprised in that crew's `charter.md`.
   - **Membrane purity:** `charter.md` is 100% self-contained and contains **zero** mentions of `northstar.md`, `manifesto.md`, `geometry.md`, `super-docs`, `PLAYBOOK_local.md`, `Super`, or `cc-dispatch`.
   - **Playbook delta purity:** `PLAYBOOK_local.md` contains only Super-side overrides to `shared/PLAYBOOK.md` (zero duplicated boilerplate).
   - **Zero secrets** anywhere in `super-docs` (names only; values live in per-crew tooling secret stores).
2. Confirm all changes are saved via `project-save` / `save` and visible on CC Dispatch.
3. Summarize the exact next step briefly (e.g., seeding `charter.md` into `<root>/corhub/nexus/roadwork/charter.md` or `/workspace/charter.md`, or assigning a Super with *"Super, take the lead on `<crew-slug>`."*).
