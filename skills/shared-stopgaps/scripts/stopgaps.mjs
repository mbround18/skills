#!/usr/bin/env node
// Both ends of "contribute back, don't fork":
//   propose  writes a dated proposal skeleton into the shared repo's specs/inbox/
//   inbox    summarises the proposals waiting there (the receiving side)
//   scan     finds every TODO(shared) marker under the project roots and says
//            where each proposal stands: inbox, specced, landed or shipped
// Read-only apart from `propose`, which writes one new file and nothing else.

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const DATE_RE = /^\d{4}-\d{2}-\d{2}-/;
const NAME_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const MARKER_RE = /TODO\(shared\):\s*([A-Za-z0-9][A-Za-z0-9._-]*)/g;
const SKIP_DIRS = new Set(["node_modules", "target", "dist", "build", ".git", ".venv", "venv", ".next", ".turbo", "vendor"]);

const expand = (p) => resolve(p.replace(/^~(?=$|\/)/, homedir()));

export function defaultShared(env = process.env) {
  return expand(env.SHARED_REPO ?? "~/development/mbround18-crates");
}

export function defaultRoots(env = process.env) {
  return (env.STOPGAP_ROOTS ?? env.LAUNCH_PROJECT_ROOTS ?? "~/development").split(":").filter(Boolean).map(expand);
}

/** A marker or proposal name without its date prefix or trailing punctuation: the key both sides share. */
export function normalize(name) {
  return name.replace(/[.,;:)]+$/, "").replace(DATE_RE, "").toLowerCase();
}

/** Every `TODO(shared): <name>` in a text, with line numbers. */
export function findMarkers(text) {
  const out = [];
  text.split("\n").forEach((line, i) => {
    for (const m of line.matchAll(MARKER_RE)) out.push({ name: m[1].replace(/[.,;:)]+$/, ""), line: i + 1 });
  });
  return out;
}

/** Proposal files in specs/inbox, with the fields a summary needs. */
export function readInbox(shared) {
  const dir = join(shared, "specs", "inbox");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".md"))
    .sort()
    .map((file) => {
      const text = readFileSync(join(dir, file), "utf8");
      const field = (re) => text.match(re)?.[1]?.trim() ?? null;
      return {
        file,
        stem: file.replace(/\.md$/, ""),
        title: field(/^#\s+(.+)$/m)?.replace(/^Proposal:\s*/i, "") ?? file,
        from: field(/^\**From\**:?\**\s*(.+)$/im),
        blocking: field(/^\**Blocking\**:?\**\s*(.+)$/im)?.split(/[.;,]/)[0] ?? (/not blocking/i.test(text) ? "no" : null),
      };
    });
}

function gitOut(repo, args) {
  const r = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8", maxBuffer: 64 << 20 });
  return r.status === 0 ? r.stdout : null;
}

/** The shared repo's default branch: origin/HEAD, else origin/main or master, else a local main or master. */
export function defaultRef(shared) {
  for (const ref of ["origin/HEAD", "origin/main", "origin/master", "main", "master"]) {
    if (gitOut(shared, ["rev-parse", "--verify", "-q", `${ref}^{commit}`]) !== null) return ref;
  }
  return null;
}

/**
 * Numbered spec folders (specs/NNN-slug/spec.md) with their text, read through git
 * so the answer doesn't depend on which branch the shared checkout is on: the
 * default branch first, then every other local and remote branch, then anything
 * uncommitted in the checkout. A spec found off the default branch carries its `ref`.
 */
export function readSpecs(shared) {
  const found = new Map();
  const add = (dir, text, ref) => {
    if (found.has(dir) || text === null) return;
    found.set(dir, { dir, num: dir.slice(0, 3), text, ...(ref ? { ref } : {}) });
  };
  const def = defaultRef(shared);
  const refs = (gitOut(shared, ["for-each-ref", "--format=%(refname:short)", "refs/heads", "refs/remotes"]) ?? "")
    .split("\n")
    .filter((r) => r && r !== "origin" && !r.endsWith("/HEAD") && r !== def);
  for (const ref of def ? [def, ...refs] : refs) {
    const names = (gitOut(shared, ["ls-tree", "--name-only", `${ref}:specs`]) ?? "").split("\n").filter((d) => /^\d{3}-/.test(d));
    for (const d of names) {
      if (!found.has(d)) add(d, gitOut(shared, ["show", `${ref}:specs/${d}/spec.md`]), ref === def ? null : ref.replace(/^origin\//, ""));
    }
  }
  const dir = join(shared, "specs");
  if (existsSync(dir)) {
    for (const d of readdirSync(dir).filter((d) => /^\d{3}-/.test(d) && existsSync(join(dir, d, "spec.md")))) {
      add(d, readFileSync(join(dir, d, "spec.md"), "utf8"), def ? "uncommitted" : null);
    }
  }
  return [...found.values()];
}

/** The default branch's CHANGELOG.md, falling back to the checkout's. */
export function changelogText(shared) {
  const def = defaultRef(shared);
  const fromGit = def ? gitOut(shared, ["show", `${def}:CHANGELOG.md`]) : null;
  if (fromGit !== null) return fromGit;
  const file = join(shared, "CHANGELOG.md");
  return existsSync(file) ? readFileSync(file, "utf8") : "";
}

/** CHANGELOG sections in file order: { version: "Unreleased" | "0.3.0", body }. */
export function readChangelog(text) {
  const sections = [];
  for (const part of text.split(/^## \[/m).slice(1)) {
    const version = part.slice(0, part.indexOf("]"));
    sections.push({ version, body: part });
  }
  return sections;
}

/**
 * Where a proposal stands, newest evidence first:
 *   shipped   a released CHANGELOG section cites its spec number, e.g. "(020)"
 *   landed    only [Unreleased] cites it: merged, not tagged yet
 *   specced   a specs/NNN-*\/spec.md names the proposal in backticks
 *   inbox     specs/inbox/ holds it
 *   orphan    the shared repo has no trace of it
 */
export function statusOf(name, { inbox = [], specs = [], changelog = [] }) {
  const key = normalize(name);
  const cited = new RegExp("`(\\d{4}-\\d{2}-\\d{2}-)?" + key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "`", "i");
  const spec = specs.find((s) => cited.test(s.text));
  if (spec) {
    const section = changelog.find((c) => c.body.includes(`(${spec.num})`));
    if (section && section.version.toLowerCase() !== "unreleased") {
      return { state: "shipped", spec: spec.dir, version: `v${section.version}` };
    }
    if (section) return { state: "landed", spec: spec.dir };
    return { state: "specced", spec: spec.dir, ...(spec.ref ? { ref: spec.ref } : {}) };
  }
  const proposal = inbox.find((p) => normalize(p.stem) === key);
  if (proposal) return { state: "inbox", file: proposal.file };
  return { state: "orphan" };
}

export function describeStatus(s) {
  switch (s.state) {
    case "shipped": return `shipped in ${s.version} (specs/${s.spec}): switch to the shared version and drop the marker`;
    case "landed": return `landed, not released yet (specs/${s.spec}): wait for the next tag`;
    case "specced": return `specced (specs/${s.spec}${s.ref ? ` on ${s.ref === "uncommitted" ? "the checkout, uncommitted" : `branch ${s.ref}`}` : ""}), not landed yet`;
    case "inbox": return `waiting in specs/inbox/${s.file} for the owner's yes`;
    default: return "no proposal in the shared repo: write one, or the marker is stale";
  }
}

/** Git repos under the roots, by their .git directory. Worktrees (.git files) are skipped so no file counts twice. */
export function findRepos(roots, { maxDepth = 4 } = {}) {
  const repos = [];
  const walk = (dir, depth) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    if (entries.some((e) => e.name === ".git" && e.isDirectory())) {
      repos.push(dir);
      return;
    }
    if (depth >= maxDepth) return;
    for (const e of entries) {
      if (e.isDirectory() && !e.name.startsWith(".") && !SKIP_DIRS.has(e.name)) walk(join(dir, e.name), depth + 1);
    }
  };
  for (const root of roots) if (existsSync(root)) walk(root, 0);
  return repos;
}

/** Markers in a repo's tracked files, via git grep so ignored and build output never count. */
export function repoMarkers(repo) {
  const r = spawnSync("git", ["-C", repo, "grep", "-n", "-I", "TODO(shared)"], { encoding: "utf8", maxBuffer: 64 << 20 });
  if (r.status !== 0) return [];
  const out = [];
  for (const line of r.stdout.split("\n")) {
    const m = line.match(/^(.*?):(\d+):(.*)$/);
    if (!m) continue;
    for (const { name } of findMarkers(m[3])) out.push({ repo, file: m[1], line: Number(m[2]), name });
  }
  return out;
}

/** Markers grouped by normalised proposal name, each with its status. */
export function scan({ roots, shared }) {
  const real = existsSync(shared) ? realpathSync(shared) : shared;
  const ctx = {
    inbox: readInbox(shared),
    specs: readSpecs(shared),
    changelog: readChangelog(changelogText(shared)),
  };
  const groups = new Map();
  for (const repo of findRepos(roots)) {
    if (realpathSync(repo) === real) continue;
    for (const m of repoMarkers(repo)) {
      const key = normalize(m.name);
      if (!groups.has(key)) groups.set(key, { name: m.name, sites: [], status: statusOf(m.name, ctx) });
      groups.get(key).sites.push(m);
    }
  }
  return [...groups.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function proposalSkeleton({ name, from, blocking, date }) {
  return `# Proposal: ${name}

**From**: ${from}, ${date}
**Blocking**: ${blocking ? "yes" : "no"}. The consumer keeps a local stopgap marked
\`TODO(shared): ${date}-${name}\`.

## Problem

<!-- What is missing or broken, and where it showed up. Concrete numbers help. -->

## Proposed API or behaviour

<!-- The crate or package, the types or targets, and what they do. -->

## Consumer and call site

<!-- Which project needs it, the file and the code that would call it. -->

## Acceptance criteria

1. <!-- Each one checkable by a test. -->

When it ships, the consumer replaces its stopgap with the shared version and
drops the TODO.
`;
}

/** Writes specs/inbox/<date>-<name>.md. Refuses a bad name or a proposal that already exists under that name. */
export function propose({ shared, name, from, blocking = false, date = new Date().toISOString().slice(0, 10) }) {
  if (!NAME_RE.test(name)) throw new Error(`name must be lowercase words joined by hyphens, e.g. gc-build-dir-pass: ${name}`);
  if (!from) throw new Error("--from <project> is required: the shared side needs to know who asked");
  const inbox = join(shared, "specs", "inbox");
  if (!existsSync(join(shared, "specs"))) throw new Error(`${shared} has no specs/ folder; is SHARED_REPO right?`);
  const taken = readInbox(shared).find((p) => normalize(p.stem) === name);
  if (taken) throw new Error(`a proposal named ${name} is already in the inbox: specs/inbox/${taken.file}`);
  const file = join(inbox, `${date}-${name}.md`);
  writeFileSync(file, proposalSkeleton({ name, from, blocking, date }), { flag: "wx" });
  return { file, marker: `TODO(shared): ${date}-${name}` };
}

export function parseArgs(argv) {
  const a = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const v = argv[i];
    if (v === "--from") a.from = argv[++i];
    else if (v === "--shared") a.shared = argv[++i];
    else if (v === "--roots") a.roots = argv[++i];
    else if (v === "--blocking") a.blocking = true;
    else if (v === "-h" || v === "--help") a.help = true;
    else a._.push(v);
  }
  return a;
}

const USAGE = `usage: stopgaps.mjs scan [--roots a:b] [--shared <repo>]
       stopgaps.mjs inbox [--shared <repo>]
       stopgaps.mjs propose <short-name> --from <project> [--blocking] [--shared <repo>]

SHARED_REPO (default ~/development/mbround18-crates) is the shared repo;
STOPGAP_ROOTS (default LAUNCH_PROJECT_ROOTS, else ~/development) are scanned.`;

export function main(argv = process.argv.slice(2), env = process.env, out = console.log) {
  const a = parseArgs(argv);
  const [cmd, ...rest] = a._;
  if (a.help || !cmd) {
    out(USAGE);
    return a.help ? 0 : 1;
  }
  const shared = a.shared ? expand(a.shared) : defaultShared(env);
  if (cmd === "inbox") {
    const items = readInbox(shared);
    if (!items.length) out(`inbox empty: ${join(shared, "specs", "inbox")}`);
    for (const p of items) out(`${p.file}\n  ${p.title}\n  from: ${p.from ?? "?"} · blocking: ${p.blocking ?? "?"}`);
    return 0;
  }
  if (cmd === "scan") {
    const roots = a.roots ? a.roots.split(":").map(expand) : defaultRoots(env);
    const groups = scan({ roots, shared });
    if (!groups.length) out("no TODO(shared) markers found");
    for (const g of groups) {
      out(`${g.name} [${g.status.state}]: ${describeStatus(g.status)}`);
      const byRepo = Map.groupBy(g.sites, (s) => s.repo);
      for (const [repo, sites] of byRepo) {
        const shown = sites.slice(0, 5).map((s) => `${s.file}:${s.line}`).join(", ");
        out(`  ${relative(homedir(), repo) || repo}: ${shown}${sites.length > 5 ? ` and ${sites.length - 5} more` : ""}`);
      }
    }
    return 0;
  }
  if (cmd === "propose") {
    try {
      const r = propose({ shared, name: rest[0], from: a.from, blocking: a.blocking });
      out(`wrote: ${r.file}`);
      out(`marker: ${r.marker}`);
      out("fill in every section; leave the file uncommitted and change nothing else in the shared repo");
      return 0;
    } catch (e) {
      out(`error: ${e.message}`);
      return 1;
    }
  }
  out(`unknown command: ${cmd}\n${USAGE}`);
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = main();
}
