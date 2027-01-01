---
name: cleanup
description: Closes a finished Claude session and removes what its work left behind - its worktree, merged branches, and the containers, networks and volumes compose started from that folder. First a read-only report that sorts everything into safe to remove, needs the user's yes, or stays, each with the reason; then a run that removes only what the report listed and looks again before each removal. Use when the user asks to "close and clean up" a session, to force-close one, to clean up after a job or a merged PR, to remove a finished worktree with its containers and volumes, or to see what a session, worktree or project left behind and how much space it takes.
---

# Cleanup

Works on one session, one worktree or one project. Script paths are
relative to this skill's directory. Needs git, and docker or tmux only if they
were used.

## 1. Report

```sh
node scripts/cleanup.mjs report session <name> --save <file>
node scripts/cleanup.mjs report worktree <path> --save <file>
node scripts/cleanup.mjs report project <name-or-path> --save <file>
```

It changes nothing. Put `<file>` in a temporary folder. Show the user the report:
what would go, what needs their yes, what stays and why, and any generated files
it names. It compares with the last fetched state; run `git fetch --prune` in the
project first if a merge is recent.

## 2. Ask

Everything under "Needs your yes" is a question of its own, asked by name:

- **Closing a session by force.** Quote the unsent text or the unfinished work
  that would be lost.
- **Volumes.** Give each name and size. Removing one can't be undone.
- **Remote branches, and containers of a folder that stays.**

A yes to the clean-up as a whole isn't a yes to these. Ask about volumes before
the run: once their containers are gone, nothing shows which folder they belong
to, and this skill won't touch them any more.

## 3. Run

```sh
node scripts/cleanup.mjs run <file> [--yes <id>]...
```

It removes what the report calls safe, plus each id given with `--yes`. Pass only
ids the user agreed to; the report prints them. Then tell the user what was
removed, what was kept and why, and the space freed, which is an estimate.

Exit codes: 0 done, 2 something had changed or failed and was kept, 1 nothing was
done because of an error. After a 2, make a new report; don't repeat the old one.

## What it never does

- Stop a session that is busy, waiting for an answer, in an unknown state, or
  running the clean-up itself. No yes changes that.
- Remove work that isn't on the default branch, uncommitted files, ignored files
  a build wouldn't recreate, protected branches, tags, stashes or the main
  checkout.
- Remove a container, network or volume because of its name. Compose's own labels
  have to name that exact folder; networks and volumes carry only the project, so
  they count through that project's containers, and stay if another folder uses
  the same project.
- Force anything in git or docker.

**When it refuses, that is the answer.** Don't delete the file in the way, remove
the folder by hand, or add a force flag. Tell the user what stays and why. One
case comes up often: git won't delete a squash-merged branch once its remote
branch is gone, so the branch stays, and deleting it is up to the user.

## Generated files

A file the project's own tools rewrite, such as `config/manifest.json`, would
otherwise look like unsaved work. The project lists such files in `.cleanup.json`
at the top of the repository:

```json
{ "generated": ["config/manifest.json"], "protected": ["demo"] }
```

- `generated`: exact paths, no patterns. A folder ends with a slash, such as
  `.e2e-shards/`, and only counts where git ignores it.
- `protected`: more branches to keep, besides the default one, `main`, `master`,
  `trunk`, `develop`, `dev`, `staging`, `production`, `gh-pages` and `release/*`.

Only the version on the default branch counts, so a session can't declare its own
work away. Propose an entry when a tool clearly writes the file, and let the user
decide. Never add one just to get a clean-up through.

## The JSON

Add `--json` to either command; `--save` always writes JSON. `run -` reads the
report from standard input. Fields are only ever added within `schema: 1`.

Report:

| Field | Meaning |
| --- | --- |
| `schema`, `created` | `1`, and when it was made |
| `target` | `kind`, `name`, `folder`, `repo`, `branch` (the last two may be null) |
| `base` | the default branch compared with, such as `origin/main`, or null |
| `summary` | counts `safe`, `yes`, `keep`; `bytes_safe`, `bytes_yes` |
| `items` | see below |
| `notes` | sentences about what couldn't be checked |

Each item:

| Field | Meaning |
| --- | --- |
| `id` | what `--yes` takes, such as `volume:app_data` |
| `kind` | `session`, `process`, `container`, `network`, `volume`, `worktree`, `branch`, `remote`, `stash` |
| `name`, `reason` | for people; the wording may change |
| `verdict` | `safe`, `yes` or `keep` |
| `bytes` | size, or null when unknown |
| `after` | ids that have to be gone first |
| `facts` | details by kind: a session's `status`, `unsent`, `blockers`; a worktree's `uncommitted`, `generated`, `ignored`, `commits` |
| `fingerprint` | the state it was in; the run keeps the item if it differs |

Run: `removed` (`id`, `kind`, `name`, `bytes`, `note`), `gone` (already removed by
something else), `kept` (`id`, `kind`, `name`, `reason`, and `code`: `keep`,
`needs_yes`, `changed`, `blocked` or `failed`), `bytes_freed`, and `ok`, false
when anything changed or failed.

An error is `{ "error", "code" }` with exit 1: `no_session`, `ambiguous`,
`no_worktree`, `main_checkout`, `no_project`, `bad_report`, `bad_yes`, `usage`,
`git` or `failed`.
