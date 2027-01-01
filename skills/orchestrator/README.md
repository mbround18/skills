# orchestrator

One Claude Code session that runs the others. Type `/orchestrator` in any
session and you end up at the same place:

| Situation | What happens |
| --- | --- |
| An orchestrator is running | its window comes to the front |
| None, and you're in `~/development` | this session becomes the orchestrator |
| None, and you're somewhere else | one is launched in `~/development`, in its own terminal |

From there, tell it what you want done. It opens a session per project in its
own terminal with a written brief, waits for each to finish, checks the
result, and comes back to you for decisions. `/orchestrator <goal>` hands it
the goal straight away.

## Install

```sh
curl -fsSL https://raw.githubusercontent.com/mbround18/skills/main/install.sh | bash -s -- orchestrator launch-project
```

This clones the repo into `~/.local/share/agent-skills` and links the skills
into `~/.claude/skills`; run it again to update. From a checkout of this
repo, `node scripts/install.mjs orchestrator launch-project` links your
working copy instead.

The hooks live in the skill itself, so your `settings.json` isn't touched.
They expect the skill at `~/.claude/skills/orchestrator`.

## How it works

- **Finding the running one.** Claude Code registers each live session under
  `~/.claude/sessions`. The orchestrator also writes a claim with its process
  id and start time to `~/.local/state/orchestrator/claim.json`. If it dies,
  the claim stops counting.
- **The name.** Only a hook can rename a running session, and the skill's
  hooks start after `/orchestrator` runs. So a session that takes the role in
  place is named `orchestrator` from your next prompt. `/rename orchestrator`
  does it at once.
- **Bringing it to the front.** On COSMIC the window is activated directly,
  provided the session is the visible tab. Otherwise, a session in tmux
  is reopened in a new window. Failing both, you get its link.

## Usage without an agent

```sh
node skills/orchestrator/scripts/orchestrator.mjs status
```

## Requirements

- Linux, Node.js 26+, Claude Code 2.1.224 or later.
- The [launch-project](../launch-project) skill, which opens and closes the
  sessions. With tmux they can be listed and closed later.
- The [cleanup](../cleanup) skill, which closes a finished job's session and
  removes what it left. Without it, sessions are closed but leftovers stay.

| Variable | Default | |
| --- | --- | --- |
| `ORCHESTRATOR_HOME` | `~/development` | the folder the orchestrator lives in |
