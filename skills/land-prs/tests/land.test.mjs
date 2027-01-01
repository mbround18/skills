import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import {
  WORKFLOW_SCOPE_FIX,
  checksState,
  classify,
  explainMergeError,
  hasWorkflowScope,
  isGitHubRemote,
  landed,
  leftovers,
  main,
  merge,
  mergeMethod,
  order,
  prune,
  renovateRebase,
  sh,
  tickRebaseBox,
} from "../scripts/land.mjs";

const pass = [{ conclusion: "SUCCESS" }];
const pr = (over = {}) => ({ number: 1, title: "t", headRefName: "feat/x", author: { login: "someone" }, isDraft: false, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", statusCheckRollup: pass, files: [], ...over });

describe("ordering and readiness", () => {
  it("merges dependency bots first, oldest first within each group", () => {
    const prs = [pr({ number: 11 }), pr({ number: 9, author: { login: "app/renovate" } }), pr({ number: 4, headRefName: "renovate/x" }), pr({ number: 10 })];
    assert.deepEqual(order(prs).map((p) => p.number), [4, 9, 10, 11]);
  });

  it("summarises checks", () => {
    assert.equal(checksState(pr()), "pass");
    assert.equal(checksState(pr({ statusCheckRollup: [] })), "none");
    assert.equal(checksState(pr({ statusCheckRollup: [{ conclusion: "SUCCESS" }, { status: "IN_PROGRESS", conclusion: "" }] })), "pending");
    assert.equal(checksState(pr({ statusCheckRollup: [{ conclusion: "FAILURE" }] })), "fail");
  });

  it("says why a PR is blocked and what to do", () => {
    assert.deepEqual(classify(pr()), { ready: true });
    assert.equal(classify(pr({ isDraft: true })).why, "draft");
    assert.equal(classify(pr({ statusCheckRollup: [{ conclusion: "FAILURE" }] })).why, "checks failing");
    assert.match(classify(pr({ mergeable: "CONFLICTING", headRefName: "renovate/a" })).next, /renovate-rebase/);
    assert.match(classify(pr({ mergeable: "CONFLICTING" })).next, /author's call/);
    assert.match(classify(pr({ mergeStateStatus: "BLOCKED" })).why, /branch protection/);
  });

  it("blocks a workflow change up front when the token can't push it", () => {
    const wf = pr({ files: [{ path: ".github/workflows/test.yml" }] });
    assert.equal(classify(wf, { workflowScope: true }).ready, true);
    assert.match(classify(wf, { workflowScope: false }).next, new RegExp(WORKFLOW_SCOPE_FIX));
  });

  it("reads the workflow scope from gh auth status", () => {
    assert.equal(hasWorkflowScope("  - Token scopes: 'gist', 'read:org', 'repo', 'workflow'"), true);
    assert.equal(hasWorkflowScope("  - Token scopes: 'gist', 'read:org', 'repo'"), false);
    assert.equal(hasWorkflowScope("logged in"), false);
  });

  it("explains merge failures", () => {
    assert.equal(explainMergeError("GraphQL: refusing to allow an OAuth App to create or update workflow `.github/workflows/test.yml` without `workflow` scope (mergePullRequest)").code, 3);
    assert.equal(explainMergeError("Pull request is not mergeable: the merge commit cannot be cleanly created").code, 4);
    assert.equal(explainMergeError("weird").code, 1);
  });

  it("picks the repo's merge method and knows a GitHub remote", () => {
    assert.equal(mergeMethod({ squashMergeAllowed: true, mergeCommitAllowed: true }), "squash");
    assert.equal(mergeMethod({ mergeCommitAllowed: true }), "merge");
    assert.equal(mergeMethod({}), "rebase");
    assert.equal(isGitHubRemote("git@github.com:a/b.git"), true);
    assert.equal(isGitHubRemote("https://git.boop.ninja/a/b.git"), false);
  });

  it("ticks Renovate's rebase box once", () => {
    const body = "x\n - [ ] <!-- rebase-check -->If you want to rebase/retry this PR, check this box\n";
    assert.match(tickRebaseBox(body), /- \[x\] <!-- rebase-check -->/);
    assert.equal(tickRebaseBox(tickRebaseBox(body)), null);
  });
});

/** A fake gh/git: answers by matching the joined argv, records every call. */
function fake(answers) {
  const calls = [];
  const run = (cmd, args) => {
    const line = `${cmd} ${args.join(" ")}`;
    calls.push(line);
    for (const [re, res] of answers) {
      if (re.test(line)) return typeof res === "function" ? res(line) : { status: 0, stderr: "", ...res };
    }
    return { status: 0, stdout: "", stderr: "" };
  };
  return { run, calls };
}
const repoAnswers = [
  [/^git remote get-url/, { stdout: "git@github.com:me/r.git" }],
  [/^gh repo view/, { stdout: JSON.stringify({ nameWithOwner: "me/r", defaultBranchRef: { name: "main" }, squashMergeAllowed: true }) }],
  [/^gh auth status/, { stdout: "Token scopes: 'repo'" }],
];

describe("merge and renovate-rebase, against a fake gh", () => {
  it("merges a green PR with the repo's method", () => {
    const { run, calls } = fake([...repoAnswers, [/^gh pr view 5/, { stdout: JSON.stringify(pr({ number: 5 })) }]]);
    assert.deepEqual(merge(run, ".", 5), { merged: true, method: "squash" });
    assert.ok(calls.includes("gh pr merge 5 --squash"));
  });

  it("waits out UNKNOWN mergeability, then refuses a conflict without merging", () => {
    let views = 0;
    const { run, calls } = fake([
      ...repoAnswers,
      [/^gh pr view 6/, () => ({ status: 0, stdout: JSON.stringify(pr({ number: 6, mergeable: views++ ? "CONFLICTING" : "UNKNOWN" })) })],
    ]);
    const r = merge(run, ".", 6, { pause: () => {} });
    assert.equal(r.merged, false);
    assert.equal(views, 2);
    assert.ok(!calls.some((c) => c.startsWith("gh pr merge")));
  });

  it("turns gh's workflow-scope refusal into the fix", () => {
    const { run } = fake([...repoAnswers, [/^gh pr view 7/, { stdout: JSON.stringify(pr({ number: 7 })) }], [/^gh pr merge/, { status: 1, stderr: "without `workflow` scope" }]]);
    const r = merge(run, ".", 7);
    assert.equal(r.code, 3);
    assert.match(r.next, /gh auth refresh/);
  });

  it("ticks the box and reports the bot's new push", () => {
    let head = "aaa";
    const body = "- [ ] <!-- rebase-check -->rebase";
    const { run, calls } = fake([
      [/^gh pr view 9 --json body/, () => ({ status: 0, stdout: JSON.stringify({ body, headRefOid: head, headRefName: "renovate/x", author: { login: "app/renovate" } }) })],
      [/^gh api -X PATCH/, () => ((head = "bbb"), { status: 0, stdout: "{}" })],
      [/^gh pr view 9 --json headRefOid/, () => ({ status: 0, stdout: JSON.stringify({ headRefOid: head }) })],
    ]);
    assert.deepEqual(renovateRebase(run, ".", 9, { pause: () => {} }), { ok: true, rebased: true, head: "bbb" });
    assert.ok(calls.some((c) => c.includes("body=- [x] <!-- rebase-check -->")));
  });

  it("won't rebase a person's branch", () => {
    const { run } = fake([[/^gh pr view 3/, { stdout: JSON.stringify({ body: "- [ ] <!-- rebase-check -->", headRefName: "feat/y", author: { login: "someone" } }) }]]);
    assert.equal(renovateRebase(run, ".", 3).ok, false);
  });

  it("the CLI refuses a non-GitHub origin", () => {
    const { run } = fake([[/^git remote get-url/, { stdout: "git@git.boop.ninja:a/b.git" }]]);
    const lines = [];
    assert.equal(main(["status"], { run, out: (l) => lines.push(l) }), 1);
    assert.match(lines.join(), /not GitHub/);
  });
});

describe("leftovers, against real repositories", () => {
  let root, origin, work;
  const git = (cwd, ...args) => {
    const r = spawnSync("git", ["-C", cwd, "-c", "commit.gpgsign=false", "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const commit = (file, text, msg) => {
    writeFileSync(join(work, file), text);
    git(work, "add", file);
    git(work, "commit", "-q", "-m", msg);
  };
  // A runner that keeps commits unsigned inside the sandbox; everything else is the real `sh`.
  const run = (cmd, args, o) => sh(cmd, cmd === "git" ? ["-c", "commit.gpgsign=false", ...args] : args, o);

  before(() => {
    root = mkdtempSync(join(tmpdir(), "land-prs-"));
    origin = join(root, "origin.git");
    work = join(root, "work");
    spawnSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
    spawnSync("git", ["clone", "-q", origin, work]);
    git(work, "switch", "-q", "-c", "main");
    commit("a.txt", "a\n", "base");
    git(work, "push", "-q", "-u", "origin", "main");
    // squashed: its content reached main as a different commit, like GitHub's squash merge
    git(work, "switch", "-q", "-c", "squashed");
    commit("b.txt", "b\n", "add b");
    commit("b.txt", "b2\n", "tweak b");
    git(work, "push", "-q", "origin", "squashed");
    git(work, "switch", "-q", "main");
    writeFileSync(join(work, "b.txt"), "b2\n");
    git(work, "add", "b.txt");
    git(work, "commit", "-q", "-m", "add b (#1)");
    // unlanded: work that never reached main
    git(work, "switch", "-q", "-c", "unlanded");
    commit("c.txt", "c\n", "add c");
    git(work, "switch", "-q", "main");
    // open: a PR still under review
    git(work, "switch", "-q", "-c", "open");
    commit("d.txt", "d\n", "add d");
    git(work, "push", "-q", "origin", "open");
    git(work, "switch", "-q", "main");
    git(work, "push", "-q", "origin", "main");
    // a clean worktree on a merged branch, and a dirty one
    git(work, "branch", "wt-merged", "main");
    git(work, "worktree", "add", "-q", join(root, "wt-merged"), "wt-merged");
    git(work, "worktree", "add", "-q", "-b", "wt-dirty", join(root, "wt-dirty"), "main");
    writeFileSync(join(root, "wt-dirty", "scratch.txt"), "unsaved\n");
    git(work, "fetch", "-q", "--prune", "origin");
  });
  after(() => rmSync(root, { recursive: true, force: true }));

  it("sees a squash merge as landed, and unlanded work as not", () => {
    assert.equal(landed(run, work, "squashed", "origin/main").landed, true);
    const u = landed(run, work, "unlanded", "origin/main");
    assert.equal(u.landed, false);
    assert.match(u.why, /1 file changed/);
  });

  it("isn't misled by a file name git quotes", () => {
    git(work, "switch", "-q", "-c", "quoted", "main");
    commit("é.txt", "work\n", "add a file with an accent");
    git(work, "switch", "-q", "main");
    assert.equal(landed(run, work, "quoted", "origin/main").landed, false);
    git(work, "branch", "-D", "quoted");
  });

  it("still sees a squash merge once the same file has moved on", () => {
    const lines = Array.from({ length: 30 }, (_, i) => `line ${i}`);
    const text = (change = {}) => lines.map((l, i) => change[i] ?? l).join("\n");
    git(work, "switch", "-q", "-c", "moved-base", "main");
    commit("long.txt", text(), "long file");
    git(work, "switch", "-q", "-c", "moved");
    commit("long.txt", text({ 2: "draft" }), "change the top");
    commit("long.txt", text({ 2: "branch" }), "change it again");
    git(work, "switch", "-q", "moved-base");
    commit("long.txt", text({ 2: "branch" }), "change the top (#9)");
    commit("long.txt", text({ 2: "branch", 27: "later" }), "change the end");
    assert.deepEqual(landed(run, work, "moved", "moved-base"), { landed: true, how: "content on the default branch" });
    commit("long.txt", text({ 2: "rewritten" }), "rewrite the top");
    assert.match(landed(run, work, "moved", "moved-base").how, /^landed in [0-9a-f]{8}$/, "later work changed the same line");
    git(work, "switch", "-q", "moved");
    commit("long.txt", text({ 2: "branch", 10: "more" }), "more work after the merge");
    assert.equal(landed(run, work, "moved", "moved-base").landed, false);
    git(work, "switch", "-q", "main");
    for (const b of ["moved", "moved-base"]) git(work, "branch", "-D", b);
  });

  it("deletes only what landed, keeps open PRs, dirty worktrees and unlanded work", () => {
    const items = leftovers(run, work, { base: "origin/main", openHeads: new Set(["open"]) });
    const verdict = (kind, name) => items.find((i) => i.kind === kind && (i.name === name || i.name.endsWith(`/${name}`)))?.verdict;
    assert.equal(verdict("branch", "squashed"), "delete");
    assert.equal(verdict("remote", "squashed"), "delete");
    assert.equal(verdict("branch", "unlanded"), "keep");
    assert.equal(verdict("branch", "open"), "keep");
    assert.equal(verdict("remote", "open"), "keep");
    assert.equal(verdict("worktree", "wt-merged"), "remove");
    assert.equal(verdict("worktree", "wt-dirty"), "keep");
    assert.equal(verdict("branch", "wt-dirty"), undefined, "a worktree's branch goes with its worktree");

    const done = prune(run, work, items);
    assert.ok(done.every((d) => d.ok), JSON.stringify(done.filter((d) => !d.ok)));
    const branches = git(work, "branch", "--format=%(refname:short)").split("\n").sort();
    assert.deepEqual(branches, ["main", "open", "unlanded", "wt-dirty"]);
    assert.equal(git(work, "ls-remote", "--heads", "origin", "squashed"), "");
    assert.match(git(work, "worktree", "list"), /wt-dirty/);
    assert.doesNotMatch(git(work, "worktree", "list"), /wt-merged/);
  });
});
