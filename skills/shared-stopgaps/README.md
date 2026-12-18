# shared-stopgaps

Keeps "contribute back, don't fork" honest. When a project needs something
that belongs in your shared library repo, this skill writes the proposal
into that repo's inbox and tags the local stopgap. Later, it finds every
stopgap across all your projects and tells you which ones can go, because
the shared version has shipped.

Without it, stopgaps outlive the feature they were waiting for: the shared
crate releases, and three projects keep their local copy because nobody
remembered they had one.

## What it does

- **`propose`** writes a dated proposal skeleton (problem, proposed API,
  consumer and call site, acceptance criteria) into
  `specs/inbox/` and prints the `TODO(shared)` marker to put on the stopgap.
- **`inbox`** summarises the proposals waiting for a decision.
- **`scan`** finds every `TODO(shared)` marker in your repos and places each
  proposal on a ladder: in the inbox, specced, landed but unreleased,
  shipped (swap it now), or orphaned (no proposal exists at all).

It only ever writes the one proposal file. Everything else is read-only.

## Install

```sh
curl -fsSL https://raw.githubusercontent.com/mbround18/skills/main/install.sh | bash -s -- shared-stopgaps
```

This clones the repo into `~/.local/share/agent-skills` and links the skill
into `~/.claude/skills/shared-stopgaps`; run it again to update. From a
checkout of this repo, `node scripts/install.mjs shared-stopgaps` links your
working copy instead.

## Usage

Ask your agent things like "propose this upstream", "check the shared
inbox" or "which stopgaps can go now?". Or run it yourself:

```sh
node skills/shared-stopgaps/scripts/stopgaps.mjs scan
# 2026-12-13-gc-build-dir-pass [specced]: specced (specs/020-gc-build-dir on branch 020-gc-build-dir), not landed yet
#   development/rust/wikijs-module-meilisearch: scripts/gc-build-dir.sh:2
# mcp-tools-from-graphql [inbox]: waiting in specs/inbox/2026-12-14-mcp-tools-from-graphql.md for the owner's yes
#   development/thunderforge/ThunderForgeVTT: crates/thunderforge-mcp/src/lib.rs:1

node skills/shared-stopgaps/scripts/stopgaps.mjs propose gc-variants --from my-project
# wrote: ~/development/mbround18-crates/specs/inbox/2026-12-17-gc-variants.md
```

## Requirements

- Node.js 26+ and git.
- A shared repo laid out like `mbround18-shared`: `specs/inbox/` for
  proposals, numbered `specs/NNN-name/spec.md` that cite the proposal in
  backticks, and a Keep a Changelog `CHANGELOG.md` whose entries cite the
  spec number, e.g. `(020)`.

| Variable | Default | |
| --- | --- | --- |
| `SHARED_REPO` | `~/development/mbround18-crates` | the shared repo |
| `STOPGAP_ROOTS` | `LAUNCH_PROJECT_ROOTS`, else `~/development` | colon-separated folders to scan |
