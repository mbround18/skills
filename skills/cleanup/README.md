# cleanup

Closes a finished Claude Code session and removes what it left on your computer:
its git worktree, merged branches, and the containers, networks and volumes that
docker compose started from that folder.

It works in two steps. The report changes nothing and tells you what is safe to
remove, what needs your yes, and what stays, with the reason for each. The run
then removes only what was in that report, and looks again right before each
removal. Anything that changed in the meantime stays.

## Install

```sh
curl -fsSL https://raw.githubusercontent.com/mbround18/skills/main/install.sh | bash -s -- cleanup
```

## Use it

Ask Claude, for example:

- "close the offroad session and clean up after it"
- "what did that worktree leave behind?"
- "how much space can I get back in civics?"

Or run it yourself:

```sh
node scripts/cleanup.mjs report session offroad-1 --save /tmp/offroad.json
node scripts/cleanup.mjs run /tmp/offroad.json --yes volume:offroad_data
```

## What stays, whatever you answer

- a session that is working or waiting for an answer
- work that isn't on the default branch yet, and uncommitted files
- protected branches, tags, stashes and the main checkout
- containers that compose didn't start from that exact folder

Volumes, remote branches and closing a session by force each need your yes by name.

## Files your tools generate

If a tool keeps rewriting a tracked file, or leaves one behind, list it in
`.cleanup.json` on your default branch so it doesn't count as unsaved work:

```json
{ "generated": ["config/manifest.json"] }
```

## Requirements

- Linux, Node.js (current LTS), git 2.38 or later
- docker and tmux, if your sessions use them
- this repository's `launch-project`, `land-prs` and `orchestrator` folders next
  to it, which the installer's full clone provides; cleanup uses their checks

The JSON for other programs is described in [SKILL.md](SKILL.md#the-json).
