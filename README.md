# skills

Personal collection of [Agent Skills](https://agentskills.io/specification) —
portable, spec-compliant `SKILL.md` packages for Claude Code and other agents
that support the format.

## Install a skill globally

One line, no manual clone (needs git and Node.js 26+):

```sh
curl -fsSL https://raw.githubusercontent.com/mbround18/skills/main/install.sh | bash -s -- pwa pdf-parse   # one or more skills
curl -fsSL https://raw.githubusercontent.com/mbround18/skills/main/install.sh | bash -s -- --all           # every skill
curl -fsSL https://raw.githubusercontent.com/mbround18/skills/main/install.sh | bash -s -- --list          # what's available
```

It keeps a shallow clone in `~/.local/share/agent-skills` (`SKILLS_HOME`)
and symlinks each skill into `~/.claude/skills/<name>` (`CLAUDE_SKILLS_DIR`),
so the skills are available in every project and session. Run it again to
update. `SKILLS_BRANCH` picks another branch.

From a checkout of this repo, the same installer links to your working copy,
so `git pull` updates the installed skills:

```sh
node scripts/install.mjs pwa      # or --all, --list, --target <dir>
```

## Skills

### [agent-confirm](skills/agent-confirm)

Lets an agent ask you before it deletes, pushes, publishes or spends: one
command opens a one-time page on `127.0.0.1` in your browser with a title,
a Markdown description and big tappable options (Accept / Reject by default,
or its own choices, several at once, or a typed answer). Your answer comes
back as one JSON line; a timeout or dismissal is an explicit non-zero "no
answer", never a yes.

```sh
node skills/agent-confirm/scripts/agent-confirm.mjs --title "Push to main?" --description "3 commits" [--option A --option B | --options-json '[…]'] [--multi] [--other]
```

### [agent-secrets](skills/agent-secrets)

Gets API keys, tokens and passwords into a project's `.env` without them
passing through the agent: the person types them into a one-time local page
and the agent only sees which keys were saved. Files git would commit are
written sops-encrypted from the repo's `.sops.yaml`, so they can be committed.

```sh
node skills/agent-secrets/scripts/agent-secrets.mjs request --env .env --key "API_TOKEN:where to find it"
```

### [agent-sudo](skills/agent-sudo)

Lets an agent ask for one command that needs your password. A terminal window
shows the exact command, folder and reason; you type `y`, then your password,
right there. The agent never sees the password and gets back the exit code.
Shells, pipes, inline code and programs your own account can edit are refused.

```sh
node skills/agent-sudo/scripts/agent-sudo.mjs --reason "nginx has a new config" -- systemctl reload nginx
node skills/agent-sudo/scripts/agent-sudo.mjs --reason "upgrade the builder" --as-me -- make builder   # asks for a password itself
```

### [agent-vote](skills/agent-vote)

Lets an agent show you images, videos or site mockups in a gallery in your
own browser, and get your thumbs up or down and notes back as JSON.
Candidates can sit beside a reference, and one overall question can close the
page. Mockups run sandboxed at desktop and phone width. What you didn't vote on
comes back as "not voted", and a timeout or closed page is never a yes.

```sh
node skills/agent-vote/scripts/agent-vote.mjs --title "Which drafts work?" --reference sheet.png --question "Good enough to go on?" a.png b.png
```

### [cleanup](skills/cleanup)

Closes a finished session and removes what its work left behind: the worktree,
merged branches, and the containers, networks and volumes compose started from
that folder. A read-only report comes first and says what is safe, what needs
your yes, and what stays. Nothing is ever forced.

```sh
node skills/cleanup/scripts/cleanup.mjs report session offroad-1 --save report.json
node skills/cleanup/scripts/cleanup.mjs run report.json
```

### [land-prs](skills/land-prs)

Lands a GitHub repo's open pull requests and cleans up after them. It merges
every green PR in a safe order (dependency bots first), gets Renovate to
rebase its own conflicting PRs, spots a token missing the `workflow` scope,
and lands commits stranded on local main through their own PR. Then it
deletes the branches and worktrees whose work landed, squash merges
included. It never force-pushes, rebases or resets main.

```sh
node skills/land-prs/scripts/land.mjs status          # PRs in merge order, ready or blocked and why
node skills/land-prs/scripts/land.mjs leftovers --prune
```

### [launch-project](skills/launch-project)

Starts `claude --remote-control` in another project's directory, in a named
tmux session with a terminal window on it, and hands back the Remote Control
link. You can fan work out across projects and pick it up from your phone.
It can also list the sessions it launched, answer a new folder's trust prompt
(which otherwise blocks Remote Control), and close a session once it has
checked for unsent input and unpushed work. Closing also removes merged git
worktrees, and `worktrees --prune` clears merged or long-idle ones across
your repos, so checkouts and their build output don't keep eating disk.

```sh
node skills/launch-project/scripts/launch.mjs <project-name-or-path> [--session-name <name>] [--prompt-file <path>]
node skills/launch-project/scripts/launch.mjs list | close <name> [--force] | trust <name> | worktrees [project] [--prune]
```

Matches project directory names case-insensitively under `~/development` (or
`LAUNCH_PROJECT_ROOTS`, colon-separated), so typos in casing don't matter.
Supports cosmic-term, kitty, alacritty, konsole, gnome-terminal, and xterm.

### [new-project](skills/new-project)

Scaffolds a new project in one of our common layouts: `rust`, `rust-react`
(an Axum server serving a Vite React TS app) or `web`. The code comes from the
upstream generators (`cargo new`, `cargo add`, `pnpm init`, `create-vite`), so
there are no templates to maintain; it adds only our conventions on top:
workspaces split into `apps/` and `crates/`/`packages/`, a Makefile whose build
runs `gc`, multi-stage Docker with cargo-chef, compose with a restart policy
that defaults to `no`, a licence and docs.

```sh
node skills/new-project/scripts/new.mjs <name> --layout <rust|rust-react|web> [--dir <parent>] [--dry-run]
```

### [orchestrator](skills/orchestrator)

One Claude session that runs the others. `/orchestrator` brings the running
one to the front, makes this session the orchestrator if it's in
`~/development`, or launches one there. It then opens a terminal session per
project with a written brief, follows them, and reports back. Its hooks live
in the skill, so `settings.json` stays as it is. Needs `launch-project`.

```sh
node skills/orchestrator/scripts/orchestrator.mjs status   # who holds the role, and every other local session
```

### [pdf-parse](skills/pdf-parse)

Turns any text PDF into clean Markdown with real heading levels and page
markers, plus heading-aware JSONL chunks (section path, page span, citation
line) ready for embeddings, RAG or an agent to read. Running headers, page
numbers and footnotes are separated out; no per-publisher rules.

```sh
node skills/pdf-parse/scripts/pdf-parse.mjs report.pdf [--pages 10-42] [--out dir]
```

### [pwa](skills/pwa)

Turns any existing web frontend, in any framework or none, into a solid
Progressive Web App. It gives the driving factors to decide by, a tiered
checklist (minimum → fully compatible → robust), dependency-free templates
(manifest, service worker, update-aware registration, offline page) and an
audit of built output that reports each frontend's tier and can gate CI.
Condensed from MDN's PWA guides.

```sh
node skills/pwa/scripts/audit.mjs dist [more-dist ...] [--require compatible] [--json]
```

### [shared-stopgaps](skills/shared-stopgaps)

Both ends of "contribute back, don't fork". It writes a proposal for the
shared library repo into its `specs/inbox/` and tags the local stopgap
`TODO(shared)`. Later it scans every project for those markers and says
whether each proposal is still in the inbox, specced, landed, shipped (swap
the stopgap now) or orphaned.

```sh
node skills/shared-stopgaps/scripts/stopgaps.mjs scan
node skills/shared-stopgaps/scripts/stopgaps.mjs propose <short-name> --from <project>
```

### [tomorrow](skills/tomorrow)

Writes or resumes `./TOMORROW.md`, a repo's hand-off note: the state of the
tree, what is uncommitted and why, what was still running, what shipped,
what is owed, and what cost time. One `/tomorrow` does both — the note's
timestamp decides whether you are pausing or returning, an hour or a week
later.

```sh
node skills/tomorrow/scripts/snapshot.mjs [repo ...]   # the facts the note is built from
```

## Adding a skill

```
skills/<skill-name>/
├── SKILL.md          # required: YAML frontmatter + instructions
├── README.md          # required: consumer-facing readme
├── package.json       # required: workspace package with a "test" script
├── tests/              # required: at least one *.test.mjs
├── scripts/           # optional: *.mjs, no dependencies unless you need one
├── references/        # optional: docs loaded on demand
└── assets/            # optional: templates, static resources
```

Follow the [Agent Skills specification](https://agentskills.io/specification):
`name` must match the directory name, lowercase with hyphens, and
`description` should say both what the skill does and when to use it. Then
add a section to this README. No installer per skill: the root
`scripts/install.mjs` installs anything with a `SKILL.md`.

See [AGENTS.md](AGENTS.md) for the full governance checklist — the root
`tests/governance.test.mjs` suite enforces it automatically.

## Workspace and tests

This repo is a [pnpm workspace](pnpm-workspace.yaml); every skill under
`skills/*` is its own package.

```sh
pnpm install
pnpm test
```

`pnpm test` runs the root governance tests (every skill has a `SKILL.md`,
`README.md`, `package.json` with a `test` script, and its own `tests/`) and
then each skill's own test suite.

## License

BSD-3-Clause — see [LICENSE](LICENSE).
