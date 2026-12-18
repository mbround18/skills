---
name: land-prs
description: Lands a GitHub repo's open pull requests and tidies up after them - merges every green PR in a safe order (dependency bots first), gets Renovate to rebase its own conflicting PRs, spots a token missing the workflow scope, lands commits stranded on local main through their own PR instead of rebasing, syncs the default branch, and deletes the branches and worktrees whose work has landed (squash merges included) while keeping anything that hasn't. Use when the user asks to "merge the PRs", "land everything", "get main up to date", "merge in all the PRs and clean up", "tidy up branches", or after a batch of PRs has gone green. GitHub only; it never force-pushes, rebases main, resets or resolves conflicts itself.
license: BSD-3-Clause
compatibility: GitHub repos, with gh (authenticated) and git. Node.js 26+. Pushes, cherry-picks and fast-forwards go through the gitops MCP server when it's available.
metadata:
  author: mbround18
---

# land-prs

Merges a repo's open PRs and leaves the default branch, local and remote,
in sync with nothing stale left behind. The script decides and explains;
you carry out the steps that need judgement or the gitops tools.

Run every command from inside the target repo: the script works on the repo
in its working directory. The `scripts/land.mjs` path below is
relative to this skill's directory, so give it as an absolute path, e.g.
`cd <repo> && node <skill-dir>/scripts/land.mjs status`.

```bash
node scripts/land.mjs status
node scripts/land.mjs merge <n> [--method squash|merge|rebase]
node scripts/land.mjs renovate-rebase <n>
node scripts/land.mjs leftovers [--prune]
```

If the origin isn't GitHub, the script says so and stops. On Forgejo
(`git.boop.ninja`), use `fj --host git.boop.ninja` by hand instead.

## The run

1. **`status`.** It prints the repo, its merge method (squash when the repo
   allows it), whether the token has the `workflow` scope, the local
   default branch's drift (unpushed commits are listed), and every open PR
   in merge order, each `ready` or `blocked: <why>` with a `next:` step.
2. **Stranded local commits.** If local main has commits origin doesn't,
   don't rebase or reset main. Put them on a branch and land them as a PR:
   - branch from `origin/<default>`;
   - copy them over with `mcp__gitops__cherry_pick`;
   - run the repo's tests in a clean worktree (`git worktree add --detach`),
     so ignored local folders can't skew the result;
   - push with `mcp__gitops__push`;
   - open the PR with `gh pr create`, with a body that says the commits were
     stranded on local main.

   It then merges with the rest.
3. **Merge the ready PRs, one at a time, in the order shown**, with
   `merge <n>`. Run `status` again after each one, because a merge can
   conflict a PR that was ready a moment ago. What `merge` does:
   - It refuses anything that isn't green.
   - It waits for GitHub to finish working out whether a PR can merge.
   - Exit 3 means the token lacks the `workflow` scope. Ask the user to run
     `! gh auth refresh -h github.com -s workflow`, then carry on.
   - Exit 4 means GitHub or the checks refused, with the reason and the
     next step.
4. **Blocked PRs.**
   - **A bot PR that conflicts:** run `renovate-rebase <n>`. It ticks
     Renovate's rebase box and waits for the bot to push. Wait for checks
     (`gh pr checks <n> --watch`), then `merge` it.
   - **A person's PR that conflicts:** report it. Resolving it is the
     author's call.
   - **Failing checks:** read the failing run. Fix it on the branch only if
     the branch is yours to change. Otherwise report it.
   - **Drafts:** leave them.
5. **Sync local main.** `git switch <default>`, `git fetch --prune`, then
   `mcp__gitops__merge_ff_only` onto `origin/<default>`. If it refuses
   because main diverged, check that every local-only commit landed (step 2
   puts them in a PR). Then ask the user before moving main to
   `origin/<default>`. Never reset on your own.
6. **`leftovers`, then `leftovers --prune`.** Each branch (local and
   remote) and each worktree gets a verdict:
   - **delete or remove:** its work is on the default branch. That means it
     merged, or the files it touched match the default branch (squash
     merges), or every commit has a patch-equivalent there.
   - **keep:** its PR is open, it has uncommitted changes, it's locked or
     checked out in the main folder, or it differs from the default branch.
     The verdict says by how much.

   Show the user the `keep` list with the reasons. `--prune` removes
   worktrees with plain `git worktree remove`, which refuses anything
   modified. It then deletes branches and remote branches that landed.
   Tags are never touched. A branch that `keep`s for "differs" may still be
   superseded (later PRs rewrote the same files). Look at the diff and ask
   before deleting it by hand.
7. **Report in one short list:** what merged (with numbers), what's still
   open and why, what was removed, what was kept and why.

## Rules

- Never force-push, rebase or reset the default branch, or create a merge
  commit to reconcile it. A non-fast-forward is someone else's work: report
  it.
- Never pass `--admin` to bypass branch protection, and never merge a PR
  whose checks are failing or pending.
- Commits you make (step 2's cherry-picks) are signed, through the gitops
  tools. If signing fails, stop and ask the user to unlock their key.
- Never put a Claude session link in a PR body or commit message.
