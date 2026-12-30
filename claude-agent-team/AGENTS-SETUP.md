# Agent team: setup

1. Unzip this into the ROOT of your repo.
   - Already have a CLAUDE.md? Paste this CLAUDE.md at the TOP of yours instead of replacing it.
   - Already have .claude/settings.json? Add the "deny" lines to your existing "permissions" instead of replacing it.
2. Folder names: the builders expect backend/, bot/, webview/, apps/driver/, apps/rider/.
   If yours differ, change the folder name in the 5 builder files in .claude/agents/
   (backend.md, whatsapp-bot.md, webview.md, driver-app.md, rider-app.md).
3. In .claude/settings.json, change ./scripts/deploy* to your real deploy script.
4. Open Claude Code in the repo and type @ — you should see the 12 agents, e.g. "planner (agent)".
5. Ask: "Use the planner agent to read the codebase and draft memory/ARCHITECTURE.md."
   Check it, then fill in the Target load numbers yourself.
6. Fill memory/PROD_BASELINE.md with what is live today.
7. Commit .claude/, CLAUDE.md and memory/ to git.
8. Start work: describe your task to the main session, e.g.
   "New feature: riders can schedule a ride for later, on WhatsApp and in the rider app."
   Bug? "Bug: drivers sometimes get the same ride twice. Start with the issue-hunter."

You can delete this file after setup.
