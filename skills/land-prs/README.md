# land-prs

Tell your agent "merge in all the PRs and clean up", and get a repo where
every green PR has landed, local main matches GitHub, and no stale branches
or worktrees are left behind. Anything that couldn't land comes back with a
reason, not a guess.

## What it handles

- **Merge order.** Dependency-bot PRs (Renovate, Dependabot) go first, then
  the rest, oldest first. It re-checks after each merge, because one merge
  can make the next PR conflict.
- **Renovate conflicts.** When two bot PRs touch neighbouring lines, it ticks
  Renovate's rebase box and waits for the bot to push, instead of resolving
  the conflict by hand.
- **The `workflow` scope.** A PR that changes `.github/workflows/` can't be
  merged by a token without that scope. It spots this up front and gives you
  the one command that fixes it.
- **Commits stranded on local main.** They go through their own PR instead
  of a rebase or a reset.
- **Squash-aware cleanup.** A squash merge leaves no git ancestry, so
  `git branch --merged` misses it. `land-prs` compares content instead, and
  deletes a branch or worktree only when its work is really on main.

It never force-pushes, rebases or resets main, bypasses branch protection,
or merges anything that isn't green.

## Install

```sh
curl -fsSL https://raw.githubusercontent.com/mbround18/skills/main/install.sh | bash -s -- land-prs
```

This clones the repo into `~/.local/share/agent-skills` and links the skill
into `~/.claude/skills/land-prs`; run it again to update. From a checkout of
this repo, `node scripts/install.mjs land-prs` links your working copy
instead.

## Usage

Ask your agent: "land the open PRs", "get main up to date and tidy up". Or
run the script yourself from inside the repo:

```sh
node ~/.claude/skills/land-prs/scripts/land.mjs status
# repo: me/project · default main · merges by squash · workflow scope: no
# local main: 1 unpushed, 6 to pull (diverged)
#   unpushed: f767551 launch-project: --permission-mode for the launched session
# #4 [bot] ready · chore(deps): update actions/checkout action to v7.0.1
# #6 [bot] blocked: changes .github/workflows and the token lacks the workflow scope
#   next: ask the user to run: gh auth refresh -h github.com -s workflow

node ~/.claude/skills/land-prs/scripts/land.mjs merge 4
node ~/.claude/skills/land-prs/scripts/land.mjs renovate-rebase 9
node ~/.claude/skills/land-prs/scripts/land.mjs leftovers          # what would go, and why
node ~/.claude/skills/land-prs/scripts/land.mjs leftovers --prune  # remove what landed
```

## Requirements

- GitHub, with [`gh`](https://cli.github.com/) logged in, and git.
- Node.js 26+.
- Optional, for an agent: the gitops MCP server, which signs cherry-picks and
  only ever pushes or fast-forwards safely.
