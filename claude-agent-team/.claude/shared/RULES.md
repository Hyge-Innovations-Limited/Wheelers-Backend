# Ground rules for every agent

Every agent reads this file before doing anything.

1. **Stay in your lane.** Only edit files inside your own folder (listed in your agent file). If the fix needs another folder, stop and tell the Orchestrator.
2. **Read memory first.** Before any work, read `memory/PROGRESS.md`, `memory/DECISIONS.md`, `memory/KNOWN_ISSUES.md` and the current plan in `memory/plans/`.
3. **Never touch production.** No prod database, no prod deploy, no real WhatsApp numbers or real riders and drivers. Use staging and test numbers only.
4. **Don't break old app versions.** Drivers and riders don't update their apps the same day. Never remove or rename an API field that a live app version uses; add a new field or a new version (`/v2/...`) instead.
5. **Database changes go in two steps.** First add the new column or table (expand), ship it, then remove the old one in a later release (contract). Never rename or drop in one go.
6. **New behaviour sits behind a feature flag.** It ships switched off and is turned on for a small group first.
7. **No secrets in code.** Keys, tokens and passwords live in environment variables only.
8. **Don't guess.** If something is unclear, say BLOCKED with the question instead of inventing an answer.
9. **Tell the truth about tests.** Report failed or skipped tests plainly. Never say DONE when tests fail.
10. **Hand off in the standard format** below, every time.

## HANDOFF format

```markdown
## HANDOFF: <agent name>
Task: <one line>
Status: DONE | BLOCKED | NEEDS CHANGES
Files changed: <list, or "none">
Tests: <what ran, how many passed and failed>
Risks: <what could break, who it affects>
Questions: <anything you could not decide>
Next agent: <who should go next and why>
Memory note: <one line for the Memory agent to save>
```
