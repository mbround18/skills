// The read-only half: everything one session, worktree or project left behind,
// each with a verdict (safe, yes, keep), a reason, and a fingerprint that the run
// step compares. Nothing here changes anything.
//
// The checks are the other skills' own: launch-project decides about sessions and
// worktrees, land-prs whether work has landed, orchestrator which sessions are live.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { landed, sh } from "../../land-prs/scripts/land.mjs";
import { closeReport, describeSession, gitState, listSessions, resolveProject } from "../../launch-project/scripts/launch.mjs";
import { defaultBase, diskBytes, parseWorktreeList, processCwds, readDeclaration, scanRepo, uncommitted } from "../../launch-project/scripts/worktrees.mjs";
import { liveSessions, paths, procInfo } from "../../orchestrator/scripts/orchestrator.mjs";
import { composeContainers, containerSizes, projectNetworks, projectVolumes, volumeSizes, volumes } from "./docker.mjs";

export const SCHEMA = 1;
const PROTECTED = /^(main|master|trunk|develop|dev|staging|production|gh-pages|releases?\/.*)$/;

export const coded = (code, message) => Object.assign(new Error(message), { code });
export const git = (cwd, ...args) => {
  const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", maxBuffer: 64 << 20 });
  return { ok: r.status === 0, stdout: (r.stdout ?? "").trim(), stderr: (r.stderr ?? "").trim() };
};
const fingerprint = (...facts) => createHash("sha256").update(JSON.stringify(facts)).digest("hex").slice(0, 16);
const plural = (n, one) => `${n} ${one}${n === 1 ? "" : "s"}`;
const inside = (path, dir) => path === dir || path.startsWith(`${dir}/`);
/** The innermost of `folders` that holds `path`: worktrees can sit inside the main checkout. */
const owner = (path, folders) => folders.filter((f) => inside(path, f)).sort((a, b) => b.length - a.length)[0];
const real = (p) => (existsSync(p) ? realpathSync(p) : resolve(p));

function under(pid, ancestor) {
  for (let p = pid; p > 1; p = procInfo(p)?.ppid ?? 0) if (p === ancestor) return true;
  return false;
}

/** The repository's worktrees, main checkout first; empty outside a repository. */
function worktreeList(dir) {
  const r = git(dir, "worktree", "list", "--porcelain");
  return r.ok ? parseWorktreeList(r.stdout) : [];
}

/** Turns what the caller named into a fixed target: the folder, its repository and its branch. */
export function resolveTarget(kind, name) {
  if (kind === "session") {
    const found = listSessions().filter((s) => s.name === name);
    if (!found.length) throw coded("no_session", `no running session is named "${name}"`);
    if (found.length > 1) throw coded("ambiguous", `${found.length} running sessions are named "${name}"`);
    const trees = existsSync(found[0].dir) ? worktreeList(found[0].dir) : [];
    const folder = owner(real(found[0].dir), trees.map((t) => t.path)) ?? real(found[0].dir);
    const tree = trees.find((t) => t.path === folder);
    return { kind, name, folder, repo: trees[0]?.path ?? null, branch: tree && !tree.main ? (tree.branch ?? null) : null };
  }
  if (kind === "worktree") {
    const folder = real(name);
    // A worktree whose folder is gone can only be found from its repository.
    const trees = worktreeList(existsSync(folder) ? folder : process.cwd());
    const tree = trees.find((t) => t.path === folder);
    if (!tree) throw coded("no_worktree", `${folder} isn't the top folder of a git worktree`);
    if (tree.main) throw coded("main_checkout", `${folder} is the main checkout, which always stays; use: report project ${folder}`);
    return { kind, name, folder, repo: trees[0].path, branch: tree.branch ?? null };
  }
  if (kind === "project") {
    let dir;
    try {
      dir = resolveProject(name);
    } catch (e) {
      throw coded("no_project", e.message);
    }
    const repo = worktreeList(dir)[0]?.path;
    if (!repo) throw coded("no_project", `${dir} isn't a git repository`);
    return { kind, name, folder: repo, repo, branch: null };
  }
  throw coded("usage", `"${kind}" isn't session, worktree or project`);
}

function sessionItems(ctx) {
  const { target, folders, scope, where } = ctx;
  const live = liveSessions(paths().sessions);
  return listSessions()
    .filter((s) => scope.includes(owner(real(s.dir), folders)))
    .map((s) => {
      const d = describeSession(s);
      const here = live.filter((l) => under(l.pid, s.pid));
      const entry = here.find((l) => l.status !== "idle") ?? here[0];
      const status = entry?.status ?? "unknown";
      const state = gitState(s.dir, { landed: (dir) => where(git(dir, "rev-parse", "HEAD").stdout) });
      const { blockers } = closeReport({ unsent: d.unsent, git: state, containers: [] });
      const named = target.kind === "session" && s.name === target.name;
      const verdict = (() => {
        if (target.kind === "session" && !named) return ["keep", "it isn't the session you named"];
        if (under(process.pid, s.pid)) return ["keep", "it's the session running this cleanup"];
        if (status === "busy") return ["keep", "it's still working"];
        if (status === "waiting") return ["keep", `it's waiting for an answer${entry.waitingFor ? ` (${entry.waitingFor})` : ""}`];
        if (status !== "idle") return ["keep", "Claude Code doesn't say whether it's working or idle"];
        if (blockers.length) return ["yes", `closing it has to be forced: ${blockers.join(", ")}`];
        if (s.kind !== "tmux" || !d.readable) return ["yes", "its screen can't be read, so unsent text there would go unnoticed"];
        if (!s.launched) return ["yes", "it wasn't started by launch-project, so it may be yours"];
        if (!named) return ["yes", "it's idle, but its job may not be finished"];
        return ["safe", "it's idle and nothing in it would be lost"];
      })();
      return {
        // tmux keeps its names apart; two plain windows can share one.
        id: `session:${s.name}${s.kind === "tmux" ? "" : `#${s.pid}`}`,
        kind: "session",
        name: s.name,
        verdict: verdict[0],
        reason: verdict[1],
        folder: owner(real(s.dir), folders),
        facts: { pid: s.pid, status, unsent: d.unsent || null, blockers, generated: state?.generated ?? [], url: d.url ?? null },
        fingerprint: fingerprint(s.pid, procInfo(s.pid)?.start, d.unsent || null, blockers, git(s.dir, "rev-parse", "HEAD").stdout, uncommitted(s.dir)?.files),
      };
    });
}

/**
 * Worktrees in scope. In a report, whatever would be closed or removed first doesn't
 * count as using one; the run step (`strict`) looks at what is really still there.
 */
function worktreeItems(ctx, sessions, containers) {
  const { target, repo, base, folders, scope, where, strict, sizes } = ctx;
  if (!repo) return [];
  const closing = strict ? [] : sessions.filter((s) => s.verdict !== "keep");
  const cwds = ctx.cwds.filter((p) => !closing.some((s) => under(p.pid, s.facts.pid)));
  const all = scanRepo(repo, { cwds, landed: (wt) => where(wt.branch ?? wt.head) });
  if (!all) throw coded("git", `git couldn't list the worktrees of ${repo}`);
  return all
    .filter((w) => scope.includes(w.path) && (target.kind === "project" || w.path === target.folder))
    .map((w) => {
      const changes = w.main && !w.bare ? uncommitted(w.path, readDeclaration(repo, base).generated) : undefined;
      const up = containers.filter((c) => c.running && owner(c.folder, folders) === w.path);
      const stuck = up.filter((c) => strict || c.folder !== w.path);
      const on = w.merged || w.main || w.prunable ? [] : git(repo, "log", "-50", "--format=%h %s", `${base}..${w.head}`).stdout.split("\n").filter(Boolean);
      let verdict = ["keep", w.reason];
      if (w.main) verdict = ["keep", "it's the main checkout"];
      else if (w.action === "prune") verdict = ["safe", "its folder is gone; only git's record of it is left"];
      else if (w.action !== "keep" && !w.merged) verdict = ["keep", `its work isn't on ${base ?? "a default branch"}`];
      else if (w.action !== "keep") verdict = ["safe", w.reason];
      const unshared = verdict[0];
      if (unshared === "safe" && stuck.length) verdict = ["keep", `containers still run from it: ${stuck.map((c) => c.name).join(", ")}`];
      return {
        id: `worktree:${w.path}`,
        kind: "worktree",
        name: w.path,
        verdict: verdict[0],
        reason: verdict[1],
        bytes: sizes && !w.main && !w.prunable ? diskBytes(w.path) : undefined,
        after: [...closing.filter((s) => s.folder === w.path).map((s) => s.id), ...up.filter((c) => c.folder === w.path).map((c) => `container:${c.name}`)],
        facts: {
          main: w.main,
          branch: w.branch ?? null,
          uncommitted: w.main ? (changes?.files ?? []) : (w.files ?? []),
          generated: [...((w.main ? changes?.generated : w.generated) ?? []).map((g) => g.path), ...(w.output ?? [])],
          ignored: w.keepers,
          commits: on,
        },
        fingerprint: fingerprint(w.head, w.branch, w.files, w.generated, w.keepers, w.output, Boolean(w.prunable)),
        // For this process only; left out of the JSON.
        scan: w,
        unshared,
      };
    });
}

function processItems({ cwds, folders, scope }, sessions) {
  return cwds
    .filter((p) => scope.includes(owner(p.cwd, folders)) && !sessions.some((s) => under(p.pid, s.facts.pid)))
    .map((p) => ({
      id: `process:${p.pid}`,
      kind: "process",
      name: `${p.comm} (${p.pid})`,
      verdict: "keep",
      reason: `it runs in ${p.cwd}; stopping it is up to you`,
      facts: { pid: p.pid, folder: p.cwd },
      fingerprint: fingerprint(p.pid, procInfo(p.pid)?.start),
    }));
}

function dockerItems(ctx, sessions, trees, containers) {
  const { folders, scope, links, sizes } = ctx;
  const mine = containers.filter((c) => scope.includes(owner(c.folder, folders)));
  const exact = mine.filter((c) => scope.includes(c.folder));
  for (const c of exact) {
    if (c.project) links.projects.set(c.project, c.folder);
    for (const v of c.volumes) links.volumes.set(v, c.folder);
  }
  const goes = (folder) => trees.some((t) => t.name === folder && t.unshared === "safe");
  const stays = "its folder stays, so it may still be in use";
  const open = (folder) => sessions.find((s) => s.folder === folder && s.verdict === "keep");
  const waits = (folder) => sessions.filter((s) => s.folder === folder && s.verdict !== "keep").map((s) => s.id);
  const rw = sizes && exact.length ? containerSizes(exact.map((c) => c.id)) : new Map();
  const items = mine.map((c) => {
    const verdict = !exact.includes(c)
      ? ["keep", `compose started it from ${c.folder}, not from the folder itself`]
      : open(c.folder)
        ? ["keep", `the session ${open(c.folder).name} stays open there`]
        : goes(c.folder)
        ? ["safe", "compose started it from this worktree, which is finished"]
        : ["yes", stays];
    return {
      id: `container:${c.name}`,
      kind: "container",
      name: c.name,
      verdict: verdict[0],
      reason: verdict[1],
      bytes: rw.get(c.id),
      after: waits(c.folder),
      facts: { id: c.id, folder: c.folder, project: c.project ?? null, running: c.running },
      fingerprint: fingerprint(c.id, c.running, c.started),
    };
  });
  const known = new Set(exact.map((c) => c.id));
  const nameOf = (id) => containers.find((c) => c.id === id)?.name ?? id.slice(0, 12);
  const elsewhere = (project, folder) => containers.find((c) => c.project === project && c.folder !== folder);
  const volumeFolder = new Map(links.volumes);

  for (const [project, folder] of links.projects) {
    for (const v of projectVolumes(project)) volumeFolder.set(v, folder);
    for (const n of projectNetworks(project)) {
      const other = elsewhere(project, folder);
      const guest = n.attached.find((id) => !known.has(id));
      let verdict = goes(folder) ? ["safe", "only this worktree's containers used it"] : ["yes", stays];
      if (open(folder)) verdict = ["keep", `the session ${open(folder).name} stays open there`];
      else if (other) verdict = ["keep", `${other.folder} uses the same compose project, "${project}"`];
      else if (guest) verdict = ["keep", `${nameOf(guest)} is connected to it`];
      items.push({
        id: `network:${n.name}`,
        kind: "network",
        name: n.name,
        verdict: verdict[0],
        reason: verdict[1],
        after: exact.filter((c) => c.project === project).map((c) => `container:${c.name}`),
        facts: { id: n.id, folder, project },
        fingerprint: fingerprint(n.id),
      });
    }
  }

  const found = volumes([...volumeFolder.keys()]);
  const bytes = sizes && found.length ? volumeSizes() : new Map();
  for (const v of found) {
    const folder = volumeFolder.get(v.name);
    const other = v.project && elsewhere(v.project, folder);
    const guest = v.users.find((id) => !known.has(id));
    let verdict = ["yes", "volumes hold data, and removing one can't be undone"];
    if (open(folder)) verdict = ["keep", `the session ${open(folder).name} stays open there`];
    else if (other) verdict = ["keep", `${other.folder} uses the same compose project, "${v.project}"`];
    else if (guest) verdict = ["keep", `${nameOf(guest)} uses it`];
    else if (v.project ? links.projects.get(v.project) !== folder : !v.anonymous) verdict = ["keep", "it was made outside this folder's compose project"];
    items.push({
      id: `volume:${v.name}`,
      kind: "volume",
      name: v.name,
      verdict: verdict[0],
      reason: verdict[1],
      bytes: bytes.get(v.name),
      after: exact.filter((c) => c.volumes.includes(v.name)).map((c) => `container:${c.name}`),
      facts: { folder, project: v.project ?? null },
      fingerprint: fingerprint(v.name, v.created),
    });
  }
  return items;
}

function branchItems(ctx, trees) {
  const { target, repo, base, where, only } = ctx;
  if (!repo || !base) return [];
  const all = target.kind === "project";
  const refs = (prefix) => git(repo, "for-each-ref", "--format=%(refname)", prefix).stdout.split("\n").filter(Boolean).map((r) => r.slice(prefix.length + 1));
  const wanted = (kind, b) => (all || b === target.branch) && (!only || only === `${kind}:${b}`);
  const declared = readDeclaration(repo, base).protected;
  const guarded = (b) => b === base.replace(/^origin\//, "") || PROTECTED.test(b) || declared.includes(b);
  const held = new Map(worktreeList(repo).filter((t) => t.branch).map((t) => [t.branch, t]));
  const isIn = (ref, into) => git(repo, "merge-base", "--is-ancestor", ref, into).ok;
  const missing = (ref) => plural(Number(git(repo, "rev-list", "--count", `${base}..${ref}`).stdout), "commit");

  const local = refs("refs/heads").filter((b) => wanted("branch", b)).map((b) => {
    const ref = `refs/heads/${b}`;
    const tree = held.get(b);
    const going = trees.find((t) => t.name === tree?.path && t.verdict === "safe");
    const upstream = git(repo, "rev-parse", "--verify", "--quiet", `${b}@{upstream}`);
    const verdict = (() => {
      if (guarded(b)) return ["keep", "it's a protected branch"];
      if (tree?.main) return ["keep", "it's checked out in the main checkout"];
      if (!where(ref)) return ["keep", `${missing(ref)} on it ${missing(ref) === "1 commit" ? "isn't" : "aren't"} on ${base}`];
      if (tree && !going) return ["keep", `it's checked out in ${tree.path}`];
      // What `git branch -d` itself will ask: merged into its upstream, or else into what's checked out.
      if (isIn(ref, upstream.ok ? upstream.stdout : "HEAD")) return ["safe", `its work is on ${base}`];
      if (isIn(ref, base)) return ["keep", "its work has landed, but git won't delete it until the main checkout is up to date"];
      return ["keep", `its work is on ${base} as a squash merge, which git can't confirm, so deleting it is up to you`];
    })();
    return {
      id: `branch:${b}`,
      kind: "branch",
      name: b,
      verdict: verdict[0],
      reason: verdict[1],
      after: going ? [going.id] : [],
      facts: { landed: Boolean(where(ref)) },
      fingerprint: fingerprint(git(repo, "rev-parse", ref).stdout),
    };
  });

  const remote = refs("refs/remotes/origin").filter((b) => b !== "HEAD" && wanted("remote", b)).map((b) => {
    const ref = `refs/remotes/origin/${b}`;
    const sha = git(repo, "rev-parse", ref).stdout;
    const verdict = guarded(b)
      ? ["keep", "it's a protected branch"]
      : where(ref)
        ? ["yes", `its work is on ${base}; deleting it changes the remote for everyone`]
        : ["keep", `${missing(ref)} on it ${missing(ref) === "1 commit" ? "isn't" : "aren't"} on ${base}`];
    // The local branch goes first: git checks it against this one.
    const first = local.find((l) => l.name === b && l.verdict === "safe");
    return { id: `remote:${b}`, kind: "remote", name: `origin/${b}`, verdict: verdict[0], reason: verdict[1], after: first ? [first.id] : [], facts: { sha }, fingerprint: fingerprint(sha) };
  });
  return [...local, ...remote];
}

function stashItems({ target, repo }) {
  if (!repo || target.kind !== "project") return [];
  const n = git(repo, "stash", "list").stdout.split("\n").filter(Boolean).length;
  return n ? [{ id: "stash", kind: "stash", name: plural(n, "stash").replace(/stashs$/, "stashes"), verdict: "keep", reason: "stashes are unfinished work", facts: { count: n }, fingerprint: fingerprint(n) }] : [];
}

/**
 * Looks at the target now. `strict` takes nothing for granted (the run step's view),
 * `only` limits the costly branch checks to one item, and `links` remembers which compose
 * projects belong to the folder once their containers, the only proof of it, are gone.
 */
export function inspectTarget(target, { strict = false, sizes = false, only, links = { projects: new Map(), volumes: new Map() } } = {}) {
  const { repo } = target;
  const trees = repo ? worktreeList(repo) : [];
  if (repo && !trees.length) throw coded("git", `${repo} isn't a git repository any more`);
  const folders = repo ? trees.map((t) => t.path) : [target.folder];
  const base = repo ? defaultBase(repo) : undefined;
  const cache = new Map();
  const ctx = {
    target, repo, base, folders, strict, sizes, only, links,
    scope: target.kind === "project" ? folders : folders.filter((f) => f === target.folder),
    cwds: processCwds(),
    /** Where the work of `ref` is on the default branch, or nothing. */
    where(ref) {
      if (!base || !ref) return undefined;
      if (!cache.has(ref)) {
        const r = landed(sh, repo, ref, base);
        cache.set(ref, r.landed ? (r.how === "merged" ? base : `${base} (${r.how})`) : undefined);
      }
      return cache.get(ref);
    },
  };
  const sessions = sessionItems(ctx);
  const { containers, note } = composeContainers();
  const worktrees = worktreeItems(ctx, sessions, containers);
  const items = [
    ...sessions,
    ...processItems(ctx, sessions),
    ...dockerItems(ctx, sessions, worktrees, containers),
    ...worktrees,
    ...branchItems(ctx, worktrees),
    ...stashItems(ctx),
  ];
  const declared = repo ? readDeclaration(repo, base) : {};
  const notes = [note, declared.error, repo && !base && "There's no default branch to compare with, so all work counts as unfinished."].filter(Boolean);
  return { base: base ?? null, items, notes };
}

/** The report as it's printed and saved: see "The JSON" in SKILL.md. */
export function report(target) {
  const { base, items, notes } = inspectTarget(target, { sizes: true });
  const clean = items.map(({ scan, unshared, folder, after = [], bytes, ...i }) => ({ ...i, bytes: bytes ?? null, after }));
  const ofVerdict = (v) => clean.filter((i) => i.verdict === v);
  const bytes = (list) => list.reduce((n, i) => n + (i.bytes ?? 0), 0);
  return {
    schema: SCHEMA,
    created: new Date().toISOString(),
    target,
    base,
    summary: {
      safe: ofVerdict("safe").length,
      yes: ofVerdict("yes").length,
      keep: ofVerdict("keep").length,
      bytes_safe: bytes(ofVerdict("safe")),
      bytes_yes: bytes(ofVerdict("yes")),
    },
    items: clean,
    notes,
  };
}
