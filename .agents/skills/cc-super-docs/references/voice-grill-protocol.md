# Voice-Interactive Grill Protocol (`cc-super` Doc Authoring)

Use this protocol whenever running `cc-super-manifesto`, `cc-super-brief`, or `cc-super-playbook` (either standalone or through the `cc-super-docs` router). It delivers relentless `grill-me` clarity in a cadence that works smoothly for **both** voice dictation / two-way voice chat and text chat.

---

## 1. Ground Yourself Before Asking Anything

Never ask the Operator to repeat facts that are already on disk or live in Dispatch. Before your first question:
1. Run `./scripts/super-docs.sh hydrate <slug> --no-live` (or `hydrate <slug>` if live Dispatch context helps) and read:
   - `shared/PLAYBOOK.md`
   - Every existing file under `crews/<slug>/` (including `notes/**`)
2. Check Crew Type (`Roadwork` vs `Utility`) and active work orders via `./scripts/roster-discover.sh --json` (best-effort).
3. If the Operator already pasted notes, a PRD, a repo URL, or a voice brain-dump, extract every concrete decision first — only grill on what is **missing, vague, or in tension**.

---

## 2. Voice-First Interview Cadence

Design every turn so it sounds crisp if read aloud and is effortless to answer in a 5–15 second voice reply:

1. **Strictly ONE question per turn.** Never bundle 3–5 numbered questions or nested `a/b/c` sub-bullets into a single message.
2. **Short spoken prose (2–4 sentences max per turn).** No markdown tables, no bold-heavy checklists, and no walls of text during the interview loop.
3. **Lead with a concrete hypothesis or default.** Ground your question in what you already read or heard so the Operator can react instead of staring at a blank page:
   - *Good:* *"From your brief, it sounds like shipping a dead-simple daily workflow matters more than power-user customization. If those collide on a tight deadline, does simplicity still win?"*
   - *Bad:* *"What are your top 5 values, trade-offs, non-goals, and quality standards?"*
4. **Distill messy voice transcripts cleanly.** Voice dictation produces run-on sentences, filler words, and occasional homophone typos. Never nitpick transcription glitches — reflect the underlying decision back in **one sharp declarative sentence** and confirm:
   - *"Got it — so the rule is plain HTML/CSS over heavy frontend frameworks, even if interactive widgets take a bit more hand-coding. Lock that in?"*
5. **Allow quick pacing commands.** If the Operator says *"skip"*, *"default is fine"*, *"you pick"*, or *"let's wrap this branch"*, accept your stated default, note it explicitly, and move smoothly to the next unresolved branch.

---

## 3. Relentless Clarity (Anti-Platitude Rules)

A doc full of platitudes gives an ephemeral Super zero leverage when a tough decision hits at 2 a.m.

- **Run the Flip Test on every stance and trade-off:** Flip the statement in your head. If the opposite sounds obviously absurd (*"We value bad quality"*, *"We want slow, buggy code"*), it is a platitude — **push back warmly** and ask what *reasonable good thing* the Operator is willing to sacrifice to get it:
  - *Pushback:* *"Everyone wants clean, reliable output — what are you actually willing to trade for it? For example, slower feature velocity, fewer integrations, or less visual polish?"*
- **Probe edge cases & stress tests:** Ask how a rule holds up under deadline pressure, maintenance entropy months from now, or when Claude Code proposes a clever shortcut.
- **Stay in your lane:** If the Operator brings up a concrete detail that belongs in a *different* doc (e.g., naming a specific library or approval gate during the `manifesto` grill), acknowledge it, jot it mentally (or note *"I'll save that for `BRIEF.md` / `PLAYBOOK_local.md`"*), and keep the current doc pure.

---

## 4. Spoken Checkpoint Before Writing

Never generate starter drafts prematurely mid-interview. Once every branch of the current skill's decision tree is resolved:

1. Give a **brief spoken-style recap** (4–6 plain sentences covering the key locked-in stances, boundaries, or rules).
2. Ask: *"Does that capture it cleanly — ready for me to write and save `<filename(s)>`?"*
3. Only after the Operator confirms, write the file(s) inside `$(./scripts/super-docs.sh path <slug>)/`, run the skill's purity audit, and commit/push via `./scripts/super-docs.sh save <slug> "<summary>"`.
