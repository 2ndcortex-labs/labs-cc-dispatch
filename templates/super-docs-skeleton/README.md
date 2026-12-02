# Roster Super Docs (`super-docs`)

This repository stores **roster-owned** operating policies and per-crew working context for ephemeral **Super** (Superintendent) sessions (Antigravity and Codex).

## Layout

```text
super-docs/
├── shared/
│   ├── PLAYBOOK.md                # Roster-wide operating policy (Operator-owned)
│   └── templates/                 # Starter stubs copied when scaffolding a new crew
│       ├── northstar.md
│       ├── manifesto.md
│       ├── BRIEF.md
│       ├── PLAYBOOK_local.md
│       ├── HANDOFF.md
│       └── DECISIONS.md
└── crews/
    └── <slug>/
        ├── northstar.md           # Project vision & definition of done (Operator-owned)
        ├── manifesto.md           # Principles, taste, non-negotiables (Operator-owned)
        ├── BRIEF.md               # Concrete scope, repos, stack, constraints (Operator-owned)
        ├── PLAYBOOK_local.md      # Crew-specific additions/overrides to shared/PLAYBOOK.md
        ├── HANDOFF.md             # Living AG <-> Codex shift handoff (Super-writable)
        ├── DECISIONS.md           # Append-only Operator rulings & discoveries (Super-writable)
        └── notes/                 # Ad-hoc working specs, checklists, drafts (Super-writable)
```

## Ownership & Safety

- **Operator-owned files** (`shared/PLAYBOOK.md`, `northstar.md`, `manifesto.md`, `BRIEF.md`, `PLAYBOOK_local.md`) are edited by humans in GitHub (or via the `cc-super-docs` skill) and treated as read-only by Supers unless explicitly instructed.
- **Super-writable files** (`HANDOFF.md`, `DECISIONS.md`, `notes/**`) are updated during a shift so another tool or host can pick up seamlessly on the next shift.
- **Never commit secrets or binaries** into this repo.
