# AGENTS.md

Instructions for any agent (Claude or otherwise) working in this repo.

## What this repo is

A pnpm workspace of portable, [agentskills.io](https://agentskills.io/specification)
-compliant Agent Skills. The root package manages the workspace; every skill
under `skills/*` is its own workspace package.

## Required structure for every skill

`skills/<skill-name>/` must contain all of the following before it is
considered done. The root `tests/governance.test.mjs` suite enforces this
automatically — it fails the build if any skill is missing a piece.

- **`SKILL.md`** — the agent-facing spec. YAML frontmatter with `name`
  (must equal the directory name, lowercase alphanumeric with single
  hyphens, ≤64 chars) and `description` (1–1024 chars, says what the skill
  does and when to use it), per the Agent Skills specification.
- **`README.md`** — a consumer-facing readme, distinct from `SKILL.md`.
  Written for a human deciding whether to install and use the skill: what it
  does, how to install it, usage examples, requirements. This is not the
  same document as `SKILL.md` and should not just restate its frontmatter.
- **`package.json`** — a valid workspace package with a `name` and a
  `scripts.test` entry.
- **`tests/`** — at least one `*.test.mjs` file, run via `scripts.test`.
  Use Node's built-in `node:test` / `node:assert` — no test framework
  dependency.

## Conventions

- Scripts are `.mjs`. Prefer zero dependencies; reach for an npm package
  only when hand-rolling it would be worse, and add it via `pnpm add`.
- Exported, testable functions over inline `main()` logic — guard the CLI
  entrypoint behind
  `if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href)`
  so scripts stay both runnable and importable by tests. Compare against the
  *real* path: installed skills are symlinks, and `import.meta.url` is always
  resolved while `process.argv[1]` is not, so the naive
  `` `file://${process.argv[1]}` `` check silently skips `main()`. The
  governance suite rejects it.
- `SKILL.md` command examples use paths relative to the skill's directory
  and must say so ("relative to this skill's directory"); an agent's working
  directory is usually the user's project, not the skill.
- Local pages: a skill that serves a page on a local port (a one-time
  portal like `agent-confirm` or `agent-secrets`) opens it in the person's
  browser itself, with agent-confirm's `openBrowser(url)` — copy it, since
  a skill should work without its siblings. It passes the
  URL as argv (`open`, `rundll32 url.dll,FileProtocolHandler`, or
  `xdg-open` only when `DISPLAY`/`WAYLAND_DISPLAY` is set), never through
  a shell. Always print `url: <url>` to stderr too, so the agent can
  relay it when no browser opens, and offer `--no-open` plus a
  `<SKILL_NAME>_NO_OPEN` env var to skip opening. The governance suite
  checks any skill whose scripts call `createServer(`.
- Checks that decide whether something may be deleted live in one place.
  `cleanup` imports them from `launch-project`, `land-prs` and `orchestrator` by
  relative path, which works because installed skills are links into a full
  clone. It's the exception; its README names the folders it needs.
- Every commit must be GPG/SSH-signed. No `--no-gpg-sign`, no unsigned
  fallback — if signing fails, stop and tell the user.
- Never include a Claude session link or `Claude-Session:` line in anything
  committed or pushed.

## Running tests

```sh
pnpm install
pnpm test          # governance tests + every skill's own tests
```

Or individually:

```sh
node --test tests/*.test.mjs                        # root governance tests
pnpm --filter launch-project test                    # one skill's tests
```

## Adding a new skill

1. Create `skills/<name>/` with `SKILL.md`, `README.md`, `package.json`
   (with a `test` script), and `tests/` containing real tests. Don't add an
   installer: the root `scripts/install.mjs <name>` (and `install.sh`, its
   remote one-liner) installs any skill with a `SKILL.md`, and the
   governance suite rejects per-skill copies.
2. Add a section to the root `README.md`, and an Install section to the
   skill's README using the one-liner.
3. Run `pnpm test` from the root — the governance suite will catch anything
   missing.
