# Roster Super Docs (`super-docs`)

This repository stores **roster-owned** operating policies and per-crew working context for ephemeral **Super** (Superintendent) sessions (Antigravity and Codex).

## Layout

```text
super-docs/
├── shared/
│   ├── PLAYBOOK.md                # Roster-wide operating policy (Operator-owned)
│   └── templates/                 # Starter stubs copied when scaffolding a project or crew
│       ├── northstar.md
│       ├── manifesto.md
│       ├── geometry.md
│       ├── charter.md
│       ├── BRIEF.md
│       ├── PLAYBOOK_local.md
│       ├── HANDOFF.md
│       └── DECISIONS.md
├── projects/
│   └── <project-slug>/            # 1 Project -> N Crews (Super + Operator only)
│       ├── northstar.md           # Timeless project mission & strategic non-goals
│       ├── manifesto.md           # Timeless craft philosophy, trade-offs & red lines
│       ├── geometry.md            # Plane breakdown (= crews), contracts & per-plane tech stacks
│       └── crews/
│           └── <crew-slug>/       # Isolated Super-side context per Crew
│               ├── charter.md     # Compiled self-contained Build-System contract (seeded into Crew)
│               ├── BRIEF.md       # Live operational ground truth (repos, envs, horizon, secret names)
│               ├── PLAYBOOK_local.md  # Crew-specific Super overrides to shared/PLAYBOOK.md
│               ├── HANDOFF.md     # Living shift handoff (Super-writable)
│               ├── DECISIONS.md   # Append-only Operator rulings & gotchas (Super-writable)
│               └── notes/         # Crew-specific working specs & drafts (Super-writable)
└── crews/                         # Optional flat layout for standalone 1-off Utility crews
    └── <slug>/
        ├── northstar.md
        ├── manifesto.md
        ├── charter.md
        ├── BRIEF.md
        ├── PLAYBOOK_local.md
        ├── HANDOFF.md
        ├── DECISIONS.md
        └── notes/
```

## Ownership & Safety

- **Operator-owned files** (`shared/PLAYBOOK.md`, `northstar.md`, `manifesto.md`, `geometry.md`, `charter.md`, `BRIEF.md`, `PLAYBOOK_local.md`) are edited by humans in GitHub or authored via the `cc-super-docs` grilling skill suite.
- **Membrane rule:** Only `charter.md` crosses into the Build System (seeded into `<root>/corhub/nexus/roadwork/charter.md` for Roadwork crews or `/workspace/charter.md` for Utility crews). All other files stay strictly Super + Operator only.
- **Super-writable files** (`HANDOFF.md`, `DECISIONS.md`, `notes/**`, and crew-side context updates in `BRIEF.md` when upstream docs evolve) are updated during a shift so another tool or host can pick up seamlessly on the next shift.
- **Never commit secrets or binaries** into this repo (record tooling secret *names* only; values live in per-crew GSM secret stores).
