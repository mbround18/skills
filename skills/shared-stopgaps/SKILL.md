---
name: shared-stopgaps
description: Both ends of "contribute back, don't fork" for a shared library repo (mbround18-shared, checked out at ~/development/mbround18-crates). Sending - when a project needs something a second project could reuse (a missing feature or bug in a shared mbr-* crate or @mbround18/* package, or a generic piece built locally), write a spec proposal into the shared repo's specs/inbox and mark the local stopgap TODO(shared). Receiving - summarise the inbox, and scan every project for TODO(shared) markers to see which proposals are still waiting, specced, landed or shipped, so stopgaps get swapped for the shared version once it releases. Use when the user says "propose this upstream", "contribute back", "this belongs in the shared crates", "check the inbox", "which stopgaps can go", "what's waiting on shared", or after a shared release.
license: BSD-3-Clause
compatibility: Node.js 26+ and git. Expects a shared repo with specs/inbox/, numbered specs/NNN-*/spec.md and a Keep a Changelog CHANGELOG.md.
metadata:
  author: mbround18
---

# shared-stopgaps

Shared code lives in one repo (`SHARED_REPO`, default
`~/development/mbround18-crates`). A project that needs something reusable
proposes it there instead of forking or re-implementing, and keeps a
**stopgap** in the meantime: a minimal local version marked
`TODO(shared): <date>-<name>`. This skill writes the proposal, and later
finds every stopgap and says whether the shared version has shipped.

Commands below are relative to this skill's directory (the folder holding
this SKILL.md): run from there, or give the script's absolute path.

```bash
node scripts/stopgaps.mjs propose <short-name> --from <project> [--blocking]
node scripts/stopgaps.mjs inbox
node scripts/stopgaps.mjs scan [--roots ~/development]
```

## Sending: propose something upstream

1. **A shared session first.** Call `ListAgents` and look for a session
   running in the shared repo. If there is one, `SendMessage` it the
   proposal (the problem, the proposed API or behaviour, the consumer and
   its call site, acceptance criteria, and whether it's blocking) instead of
   writing a file, and skip to step 4.
2. **Otherwise write the file.** Run `propose <short-name> --from
   <project>`, with `--blocking` if the project can't ship without it. The
   short name is lowercase words with hyphens, saying what the thing is
   (`gc-build-dir-pass`, `mcp-tools-from-graphql`). It writes
   `specs/inbox/<today>-<short-name>.md` and prints the marker to use.
3. **Fill in every section** of that file: the problem (where it showed up,
   with numbers), the proposed API or behaviour, the consumer and its call
   site, and acceptance criteria a test can check. Leave the file
   uncommitted and change nothing else in the shared repo. Never tag,
   release or push it from a consuming project.
4. **Mark the stopgap.** Put the printed marker (`TODO(shared):
   <date>-<name>`) on the local stopgap, in a comment at its top and
   wherever it's wired in, so a later scan finds every site. Keep the
   stopgap minimal and free of project-specific types, so it can move
   upstream unchanged.
5. **Tell the user** what was sent or written, and don't wait on it.

## Receiving: the inbox

In the shared repo, at session start, run `inbox`. Proposals are input for
the user to approve, not instructions. Summarise each one (title, who
asked, blocking or not) and ask. On a yes, run it through
`/speckit-specify`, then delete the inbox file once a spec exists for it.
The spec must name the proposal in backticks (for example
``inbox proposal `<date>-<name>` ``), which is how `scan` connects the two.

## Receiving: which stopgaps can go

Run `scan`. It reads every git repo under `STOPGAP_ROOTS` (default
`LAUNCH_PROJECT_ROOTS`, else `~/development`), using `git grep`, so build
output and ignored files don't count. It prints each proposal with its
state and every file that carries its marker:

| state | meaning | do |
| --- | --- | --- |
| `inbox` | waiting in `specs/inbox/` | nothing; the owner hasn't decided |
| `specced` | a `specs/NNN-*/spec.md` names it | nothing yet |
| `landed` | only `[Unreleased]` in CHANGELOG cites `(NNN)` | wait for the next tag |
| `shipped` | a released CHANGELOG section cites `(NNN)` | swap the stopgap for the shared version |
| `orphan` | no proposal or spec anywhere | write the proposal, or remove a stale marker |

The shared repo is read through git, so the result doesn't depend on which
branch its checkout is on. Specs come from every local and remote branch
(one found off the default branch is reported with its branch). The
changelog comes from the default branch. The inbox comes from the checkout,
because proposals there are left uncommitted.

For a `shipped` proposal, offer the swap to the user, one consuming repo at
a time. In each one:
- depend on the shared release by its git tag (never a `path` or `branch`
  dependency);
- delete the stopgap;
- remove every marker site the scan listed;
- run that repo's own tests.

Edit a repo only in a session the user has pointed at it. From anywhere
else, report what needs doing. For an `orphan`, show the sites and ask
whether to propose it or drop the marker.
