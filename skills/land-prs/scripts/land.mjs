#!/usr/bin/env node
// Lands a GitHub repo's open pull requests and tidies up after them:
//   status           open PRs in merge order, each ready or blocked (and why),
//                    the token's workflow scope, and local default-branch drift
//   merge <n>        merges one PR, only if it is green; explains a refusal
//   renovate-rebase <n>  ticks Renovate's rebase box and waits for the new push
//   leftovers        local/remote branches and worktrees, each landed or kept
//   leftovers --prune  deletes only what landed, with git's safe forms
// It never force-pushes, rebases, resets or resolves a conflict itself.

import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const WORKFLOW_SCOPE_FIX = "gh auth refresh -h github.com -s workflow";
const BOTS = /^(renovate|dependabot)(\[bot\])?$|^app\/(renovate|dependabot)$/i;
const BOT_BRANCH = /^(renovate|dependabot)\//;
const REBASE_BOX = /- \[ \] (<!-- rebase-check -->)/;
const PR_FIELDS = "number,title,headRefName,author,isDraft,mergeable,mergeStateStatus,statusCheckRollup,files";

/** Runs a command; returns { status, stdout, stderr }. Tests swap this out. */
export function sh(cmd, args, { cwd } = {}) {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8", maxBuffer: 64 << 20 });
  return { status: r.status ?? 1, stdout: (r.stdout ?? "").trim(), stderr: (r.stderr ?? r.error?.message ?? "").trim() };
}

export const isBot = (pr) => BOTS.test(pr.author?.login ?? "") || BOT_BRANCH.test(pr.headRefName ?? "");
export const touchesWorkflows = (pr) => (pr.files ?? []).some((f) => f.path.startsWith(".github/workflows/"));

/** Merge order: dependency bots first (small, independent), then the rest; oldest first within each. */
export function order(prs) {
  return [...prs].sort((a, b) => Number(isBot(b)) - Number(isBot(a)) || a.number - b.number);
}

/** One summary of a PR's checks: "pass", "pending", "fail" or "none". */
export function checksState(pr) {
  const runs = pr.statusCheckRollup ?? [];
  if (!runs.length) return "none";
  const states = runs.map((c) => (c.conclusion || c.state || c.status || "").toUpperCase());
  if (states.some((s) => ["FAILURE", "ERROR", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE"].includes(s))) return "fail";
  if (states.some((s) => ["PENDING", "QUEUED", "IN_PROGRESS", "EXPECTED", "WAITING", ""].includes(s))) return "pending";
  return "pass";
}

/** Whether a PR can be merged now, and if not, the reason and what to do about it. */
export function classify(pr, { workflowScope = true } = {}) {
  const checks = checksState(pr);
  if (pr.isDraft) return { ready: false, why: "draft", next: "leave it; the author hasn't marked it ready" };
  if (checks === "fail") return { ready: false, why: "checks failing", next: "read the failing run; fix it on the branch or report it" };
  if (checks === "pending") return { ready: false, why: "checks still running", next: "wait for them (gh pr checks <n> --watch)" };
  if (pr.mergeable === "CONFLICTING") {
    return isBot(pr)
      ? { ready: false, why: "conflicts with the default branch", next: "renovate-rebase <n>: let the bot rebase its own branch" }
      : { ready: false, why: "conflicts with the default branch", next: "report it; resolving is the author's call" };
  }
  if (pr.mergeable !== "MERGEABLE") return { ready: false, why: `mergeability ${String(pr.mergeable).toLowerCase()}`, next: "check again in a moment" };
  if (["BLOCKED", "BEHIND", "DIRTY"].includes(pr.mergeStateStatus)) {
    return { ready: false, why: `branch protection says ${pr.mergeStateStatus.toLowerCase()}`, next: "report it; a required review or update is missing" };
  }
  if (touchesWorkflows(pr) && !workflowScope) {
    return { ready: false, why: "changes .github/workflows and the token lacks the workflow scope", next: `ask the user to run: ${WORKFLOW_SCOPE_FIX}` };
  }
  return { ready: true };
}

/** Whether `gh auth status` lists the workflow scope. Unknown counts as missing. */
export function hasWorkflowScope(authStatus) {
  const line = authStatus.split("\n").find((l) => /Token scopes:/i.test(l));
  return Boolean(line && /'workflow'|"workflow"|\bworkflow\b/.test(line.split(":").slice(1).join(":")));
}

/** Turns a `gh pr merge` failure into a reason and a next step. */
export function explainMergeError(stderr) {
  if (/without `?workflow`? scope/i.test(stderr)) return { code: 3, why: "the token lacks the workflow scope", next: `ask the user to run: ${WORKFLOW_SCOPE_FIX}` };
  if (/not mergeable|merge conflict|conflict/i.test(stderr)) return { code: 4, why: "conflicts with the default branch", next: "renovate-rebase <n> for a bot PR; otherwise report it" };
  if (/required status check|review(s)? required|protected branch/i.test(stderr)) return { code: 4, why: "branch protection refused it", next: "report it" };
  return { code: 1, why: stderr.split("\n").slice(-2).join(" ").trim() || "gh pr merge failed", next: "report it" };
}

/** Squash if the repo allows it (this keeps history to one commit per PR), else merge, else rebase. */
export function mergeMethod(repo) {
  if (repo.squashMergeAllowed) return "squash";
  if (repo.mergeCommitAllowed) return "merge";
  return "rebase";
}

/** Ticks Renovate's "rebase/retry" box; null if there is no unticked box. */
export function tickRebaseBox(body) {
  return REBASE_BOX.test(body ?? "") ? body.replace(REBASE_BOX, "- [x] $1") : null;
}

export function isGitHubRemote(url) {
  return /^(git@github\.com:|https:\/\/github\.com\/|ssh:\/\/git@github\.com\/)/.test(url ?? "");
}

function json(run, args, cwd) {
  const r = run("gh", args, { cwd });
  if (r.status !== 0) throw new Error(r.stderr || `gh ${args.join(" ")} failed`);
  return JSON.parse(r.stdout);
}

function authScope(run, cwd) {
  const r = run("gh", ["auth", "status"], { cwd });
  return hasWorkflowScope(`${r.stdout}\n${r.stderr}`);
}

export function repoInfo(run, cwd) {
  const url = run("git", ["remote", "get-url", "origin"], { cwd }).stdout;
  if (!isGitHubRemote(url)) throw new Error(`origin is not GitHub (${url || "none"}); land-prs drives gh only`);
  const repo = json(run, ["repo", "view", "--json", "nameWithOwner,defaultBranchRef,squashMergeAllowed,mergeCommitAllowed,rebaseMergeAllowed"], cwd);
  return { ...repo, defaultBranch: repo.defaultBranchRef?.name ?? "main" };
}

/** Local default branch against origin: commits only here (unpushed) and only there (to pull). */
export function drift(run, cwd, branch) {
  run("git", ["fetch", "--prune", "-q", "origin"], { cwd });
  const count = (range) => {
    const r = run("git", ["rev-list", "--count", range], { cwd });
    return r.status === 0 ? Number(r.stdout) : 0;
  };
  const ahead = count(`origin/${branch}..${branch}`);
  const unpushed = ahead ? run("git", ["log", "--format=%h %s", `origin/${branch}..${branch}`], { cwd }).stdout.split("\n") : [];
  return { ahead, behind: count(`${branch}..origin/${branch}`), unpushed };
}

export function status(run, cwd) {
  const repo = repoInfo(run, cwd);
  const workflowScope = authScope(run, cwd);
  const prs = order(json(run, ["pr", "list", "--state", "open", "--limit", "100", "--json", PR_FIELDS], cwd));
  return {
    repo,
    workflowScope,
    method: mergeMethod(repo),
    prs: prs.map((pr) => ({ pr, ...classify(pr, { workflowScope }) })),
    drift: drift(run, cwd, repo.defaultBranch),
  };
}

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Merges one PR if it is ready now. Waits out GitHub's "UNKNOWN" mergeability for up to `waitMs`. */
export function merge(run, cwd, number, { method, waitMs = 30000, pause = sleep } = {}) {
  const repo = repoInfo(run, cwd);
  const workflowScope = authScope(run, cwd);
  let pr;
  for (let waited = 0; ; waited += 5000) {
    pr = json(run, ["pr", "view", String(number), "--json", PR_FIELDS], cwd);
    if (pr.mergeable !== "UNKNOWN" || waited >= waitMs) break;
    pause(5000);
  }
  const verdict = classify(pr, { workflowScope });
  if (!verdict.ready) return { merged: false, code: 4, why: verdict.why, next: verdict.next.replace("<n>", String(number)) };
  const how = method ?? mergeMethod(repo);
  const r = run("gh", ["pr", "merge", String(number), `--${how}`], { cwd });
  if (r.status !== 0) {
    const e = explainMergeError(r.stderr);
    return { merged: false, code: e.code, why: e.why, next: e.next.replace("<n>", String(number)) };
  }
  return { merged: true, method: how };
}

/** Ticks the rebase box on a Renovate PR, then waits up to `waitMs` for the bot to push. */
export function renovateRebase(run, cwd, number, { waitMs = 300000, pause = sleep } = {}) {
  const pr = json(run, ["pr", "view", String(number), "--json", "body,headRefOid,headRefName,author"], cwd);
  if (!isBot(pr)) return { ok: false, why: `#${number} isn't a Renovate or Dependabot PR; rebasing someone's branch is their call` };
  const body = tickRebaseBox(pr.body);
  if (!body) return { ok: false, why: "no unticked rebase box in the PR body (already ticked, or not Renovate)" };
  const r = run("gh", ["api", "-X", "PATCH", `repos/{owner}/{repo}/pulls/${number}`, "-f", `body=${body}`], { cwd });
  if (r.status !== 0) return { ok: false, why: r.stderr || "could not edit the PR body" };
  for (let waited = 0; waited < waitMs; waited += 15000) {
    pause(15000);
    const now = json(run, ["pr", "view", String(number), "--json", "headRefOid"], cwd).headRefOid;
    if (now !== pr.headRefOid) return { ok: true, rebased: true, head: now };
  }
  return { ok: true, rebased: false, why: "box ticked; the bot hasn't pushed yet. Check again later" };
}

/** How many commits of the default branch `landed` tries before it gives up and keeps the branch. */
const MAX_TRIES = 20;

/**
 * Whether a branch's work is already on `base`. Squash merges leave no ancestry,
 * so after the ancestor test it asks git to merge the branch in memory: if that
 * leaves `base` as it is, everything the branch did is there. Failing that, every
 * commit must have a patch-equivalent on `base`, or `base` must have held all of it
 * at an earlier commit, before later work changed the same lines. File names only
 * decide which commits to try: git quotes unusual ones, and a name that matches
 * nothing looks the same as no difference.
 */
export function landed(run, cwd, ref, base) {
  const git = (...args) => run("git", args, { cwd });
  if (git("merge-base", "--is-ancestor", ref, base).status === 0) return { landed: true, how: "merged" };
  const mb = git("merge-base", base, ref).stdout;
  if (!mb) return { landed: false, why: `shares no history with ${base}` };
  if (git("diff", "--quiet", mb, ref).status === 0) return { landed: true, how: "no changes of its own" };
  const holds = (commit) => {
    const merged = git("merge-tree", "--write-tree", commit, ref);
    const tree = git("rev-parse", "--verify", `${commit}^{tree}`).stdout;
    return merged.status === 0 && tree !== "" && merged.stdout === tree;
  };
  if (holds(base)) return { landed: true, how: "content on the default branch" };
  // `git cherry` leaves merge commits out, and one can hold work of its own.
  const merges = git("rev-list", "--merges", "--count", `${base}..${ref}`).stdout;
  const cherry = git("cherry", base, ref).stdout.split("\n").filter(Boolean);
  if (merges === "0" && cherry.length && cherry.every((l) => l.startsWith("-"))) return { landed: true, how: "every commit picked" };
  // The commit that landed a branch touched its files, so the closest matches are tried first.
  const files = new Set(git("diff", "--name-only", "--no-renames", mb, ref).stdout.split("\n"));
  const at = git("log", "--diff-merges=first-parent", "--no-renames", "--name-only", "--format=%x00%H", `${mb}..${base}`)
    .stdout.split("\0")
    .filter(Boolean)
    .map((c) => c.split("\n").filter(Boolean))
    .map(([commit, ...names]) => ({ commit, shared: names.filter((n) => files.has(n)).length }))
    .filter((c) => c.shared)
    .sort((x, y) => y.shared - x.shared)
    .slice(0, MAX_TRIES)
    .find((c) => holds(c.commit))?.commit;
  if (at) return { landed: true, how: `landed in ${at.slice(0, 8)}` };
  const stat = git("diff", "--shortstat", mb, ref).stdout;
  return { landed: false, why: `differs from ${base}${stat ? `: ${stat}` : ""}` };
}

function worktrees(run, cwd) {
  const out = run("git", ["worktree", "list", "--porcelain"], { cwd }).stdout;
  return out.split("\n\n").filter(Boolean).map((block) => {
    const get = (k) => block.split("\n").find((l) => l.startsWith(`${k} `))?.slice(k.length + 1);
    return { path: get("worktree"), branch: get("branch")?.replace("refs/heads/", ""), prunable: /\nprunable/.test(`\n${block}`), locked: /\nlocked/.test(`\n${block}`) };
  });
}

/** Every branch and worktree besides the default branch, with a verdict. Open PR heads are kept. */
export function leftovers(run, cwd, { base, openHeads = new Set() } = {}) {
  const def = base.replace(/^origin\//, "");
  const items = [];
  const trees = worktrees(run, cwd);
  const main = trees[0]?.path;
  for (const wt of trees.slice(1)) {
    if (wt.prunable) {
      items.push({ kind: "worktree", name: wt.path, branch: wt.branch, verdict: "prune", why: "folder is gone" });
      continue;
    }
    const dirty = run("git", ["-C", wt.path, "status", "--porcelain"], {}).stdout;
    if (wt.locked) items.push({ kind: "worktree", name: wt.path, branch: wt.branch, verdict: "keep", why: "locked" });
    else if (dirty) items.push({ kind: "worktree", name: wt.path, branch: wt.branch, verdict: "keep", why: "uncommitted changes" });
    else if (wt.branch && openHeads.has(wt.branch)) items.push({ kind: "worktree", name: wt.path, branch: wt.branch, verdict: "keep", why: "its PR is open" });
    else {
      const l = wt.branch ? landed(run, cwd, wt.branch, base) : { landed: false, why: "detached HEAD" };
      items.push({ kind: "worktree", name: wt.path, branch: wt.branch, verdict: l.landed ? "remove" : "keep", why: l.landed ? l.how : l.why });
    }
  }
  const held = new Map(trees.map((t) => [t.branch, t.path]));
  const local = run("git", ["for-each-ref", "--format=%(refname:short)", "refs/heads"], { cwd }).stdout.split("\n").filter(Boolean);
  for (const b of local) {
    if (b === def) continue;
    if (held.get(b) === main) {
      items.push({ kind: "branch", name: b, verdict: "keep", why: "checked out in the main folder" });
      continue;
    }
    if (held.has(b)) continue; // its worktree's verdict covers it; removing the worktree deletes the branch
    if (openHeads.has(b)) {
      items.push({ kind: "branch", name: b, verdict: "keep", why: "its PR is open" });
      continue;
    }
    const l = landed(run, cwd, b, base);
    items.push({ kind: "branch", name: b, verdict: l.landed ? "delete" : "keep", why: l.landed ? l.how : l.why });
  }
  const remote = run("git", ["for-each-ref", "--format=%(refname:short)", "refs/remotes/origin"], { cwd }).stdout.split("\n").filter(Boolean);
  for (const r of remote) {
    const b = r.replace(/^origin\//, "");
    if (b === def || b === "HEAD" || r === "origin") continue;
    if (openHeads.has(b)) {
      items.push({ kind: "remote", name: b, verdict: "keep", why: "its PR is open" });
      continue;
    }
    const l = landed(run, cwd, r, base);
    items.push({ kind: "remote", name: b, verdict: l.landed ? "delete" : "keep", why: l.landed ? l.how : l.why });
  }
  return items;
}

/** Carries out the verdicts: worktrees first (they hold branches), then local, then remote branches. */
export function prune(run, cwd, items) {
  const done = [];
  for (const it of items.filter((i) => i.kind === "worktree")) {
    if (it.verdict === "prune") done.push({ ...it, ok: run("git", ["worktree", "prune"], { cwd }).status === 0 });
    if (it.verdict === "remove") {
      const ok = run("git", ["worktree", "remove", it.name], { cwd }).status === 0;
      done.push({ ...it, ok });
      if (ok && it.branch) items.push({ kind: "branch", name: it.branch, verdict: "delete", why: it.why });
    }
  }
  const seen = new Set();
  for (const it of items.filter((i) => i.kind === "branch" && i.verdict === "delete")) {
    if (seen.has(it.name)) continue;
    seen.add(it.name);
    // -D because a squash merge leaves no ancestry; `landed` already checked the content.
    done.push({ ...it, ok: run("git", ["branch", "-D", it.name], { cwd }).status === 0 });
  }
  for (const it of items.filter((i) => i.kind === "remote" && i.verdict === "delete")) {
    done.push({ ...it, ok: run("git", ["push", "origin", "--delete", it.name], { cwd }).status === 0 });
  }
  run("git", ["fetch", "--prune", "-q", "origin"], { cwd });
  return done;
}

const USAGE = `usage: land.mjs status
       land.mjs merge <n> [--method squash|merge|rebase]
       land.mjs renovate-rebase <n>
       land.mjs leftovers [--prune]
Run from inside the repository.`;

export function main(argv = process.argv.slice(2), { run = sh, cwd = process.cwd(), out = console.log } = {}) {
  const [cmd, ...rest] = argv;
  const flag = (f) => rest.includes(f);
  const opt = (f) => (rest.includes(f) ? rest[rest.indexOf(f) + 1] : undefined);
  try {
    if (cmd === "status") {
      const s = status(run, cwd);
      out(`repo: ${s.repo.nameWithOwner} · default ${s.repo.defaultBranch} · merges by ${s.method} · workflow scope: ${s.workflowScope ? "yes" : "no"}`);
      const d = s.drift;
      out(`local ${s.repo.defaultBranch}: ${d.ahead} unpushed, ${d.behind} to pull${d.ahead && d.behind ? " (diverged)" : ""}`);
      for (const c of d.unpushed) out(`  unpushed: ${c}`);
      if (!s.prs.length) out("no open pull requests");
      for (const { pr, ready, why, next } of s.prs) {
        const who = isBot(pr) ? " [bot]" : "";
        out(`#${pr.number}${who} ${ready ? "ready" : `blocked: ${why}`} · ${pr.title}`);
        if (!ready) out(`  next: ${next.replace("<n>", String(pr.number))}`);
      }
      return 0;
    }
    if (cmd === "merge") {
      const n = Number(rest[0]);
      if (!n) throw new Error("merge needs a PR number");
      const r = merge(run, cwd, n, { method: opt("--method") });
      if (r.merged) {
        out(`merged #${n} (${r.method})`);
        return 0;
      }
      out(`not merged #${n}: ${r.why}\n  next: ${r.next}`);
      return r.code;
    }
    if (cmd === "renovate-rebase") {
      const n = Number(rest[0]);
      if (!n) throw new Error("renovate-rebase needs a PR number");
      const r = renovateRebase(run, cwd, n);
      out(r.ok ? (r.rebased ? `rebased #${n}: new head ${r.head.slice(0, 7)}; wait for checks, then merge` : `#${n}: ${r.why}`) : `not rebased #${n}: ${r.why}`);
      return r.ok ? 0 : 1;
    }
    if (cmd === "leftovers") {
      const repo = repoInfo(run, cwd);
      run("git", ["fetch", "--prune", "-q", "origin"], { cwd });
      const openHeads = new Set(json(run, ["pr", "list", "--state", "open", "--limit", "200", "--json", "headRefName"], cwd).map((p) => p.headRefName));
      const items = leftovers(run, cwd, { base: `origin/${repo.defaultBranch}`, openHeads });
      if (!items.length) out("nothing left over");
      for (const i of items) out(`${i.verdict.padEnd(6)} ${i.kind.padEnd(8)} ${i.name}${i.kind === "worktree" && i.branch ? ` [${i.branch}]` : ""} · ${i.why}`);
      if (flag("--prune")) {
        const done = prune(run, cwd, items);
        for (const d of done) out(`${d.ok ? "removed" : "FAILED "} ${d.kind} ${d.name}`);
        return done.every((d) => d.ok) ? 0 : 1;
      }
      return 0;
    }
  } catch (e) {
    out(`error: ${e.message}`);
    return 1;
  }
  out(USAGE);
  return cmd === "-h" || cmd === "--help" ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = main();
}
