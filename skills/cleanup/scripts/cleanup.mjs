#!/usr/bin/env node
// Closes a finished session and removes what its work left behind, in two steps:
//   report  looks, changes nothing, and says what is safe, what needs the user's
//           yes, and what stays
//   run     removes only what that report listed, looking again before each removal
// It uses only the forms that refuse to lose work: `git worktree remove` and
// `git branch -d` without force, `docker rm` and `docker volume rm` without -f.

import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { landed, sh } from "../../land-prs/scripts/land.mjs";
import { closeSession } from "../../launch-project/scripts/launch.mjs";
import { cleanUp, defaultBase, human } from "../../launch-project/scripts/worktrees.mjs";
import { docker } from "./docker.mjs";
import { SCHEMA, coded, git, inspectTarget, report, resolveTarget } from "./report.mjs";

/** A session holds its worktree, containers hold networks and volumes, a worktree holds its branch. */
const ORDER = ["session", "container", "network", "volume", "worktree", "branch", "remote"];
/** How long a closed session's own helpers get to go away. */
const LINGER_MS = 10_000;

const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const last = (text) => text.split("\n").filter(Boolean).at(-1) ?? "no reason given";
const outcome = (r, note) => (r.ok ? { ok: true, note } : { ok: false, note: last(r.stderr) });

const REMOVE = {
  session({ facts }, { repo }) {
    const base = repo && defaultBase(repo);
    const r = closeSession(String(facts.pid), {
      force: facts.blockers.length > 0,
      tidy: false,
      landed: (dir) => base && landed(sh, dir, "HEAD", base).landed,
    });
    return r.closed ? { ok: true, note: "closed" } : { ok: false, note: r.blockers.length ? `launch-project refused: ${r.blockers.join(", ")}` : "it didn't stop" };
  },
  container({ facts }) {
    if (facts.running) {
      const r = docker("stop", facts.id);
      if (!r.ok) return outcome(r);
    }
    return outcome(docker("rm", facts.id), facts.running ? "stopped and removed" : "removed");
  },
  network: ({ facts }) => outcome(docker("network", "rm", facts.id), "removed"),
  volume: ({ name }) => outcome(docker("volume", "rm", name), "removed"),
  worktree({ name, scan }, { repo }) {
    // Only this record: `git worktree prune` would also drop others the report didn't list.
    if (scan.action === "prune") return outcome(git(repo, "worktree", "remove", name), "git's record removed");
    return cleanUp({ ...scan, action: "remove" });
  },
  branch: ({ name }, { repo }) => outcome(git(repo, "branch", "-d", "--", name), "deleted"),
  remote({ name, facts }, { repo }) {
    const branch = name.replace(/^origin\//, "");
    const now = git(repo, "ls-remote", "--heads", "origin", `refs/heads/${branch}`);
    if (!now.ok) return outcome(now);
    if (now.stdout.split(/\s/)[0] !== facts.sha) return { ok: false, changed: true, note: "the branch on the remote isn't where it was last fetched" };
    return outcome(git(repo, "push", "origin", "--delete", `refs/heads/${branch}`), "deleted on the remote");
  },
};

/**
 * Carries out `plan`, a report. `yes` holds the ids the user agreed to, one by one.
 * Each item is looked up again first, so the plan only ever narrows what can go:
 * nothing is removed because the file says so.
 */
export function run(plan, yes = []) {
  if (plan?.schema !== SCHEMA || !plan.target?.folder || !Array.isArray(plan.items)) throw coded("bad_report", `that isn't a cleanup report with schema ${SCHEMA}`);
  for (const id of yes) {
    const item = plan.items.find((i) => i.id === id);
    if (!item) throw coded("bad_yes", `"${id}" isn't in the report`);
    if (item.verdict === "keep") throw coded("bad_yes", `${id} stays whatever the answer: ${item.reason}`);
  }
  const { target } = plan;
  const links = { projects: new Map(), volumes: new Map() };
  inspectTarget(target, { links, only: "none" });
  const done = new Set();
  const result = { schema: SCHEMA, target, removed: [], kept: [], gone: [], bytes_freed: 0 };
  const rank = (i) => (ORDER.includes(i.kind) ? ORDER.indexOf(i.kind) : ORDER.length);

  for (const item of [...plan.items].sort((a, b) => rank(a) - rank(b))) {
    const { id, kind, name } = item;
    const keep = (code, reason) => result.kept.push({ id, kind, name, code, reason });
    if (item.verdict === "keep" || !REMOVE[kind]) {
      keep("keep", item.reason);
      continue;
    }
    if (item.verdict === "yes" && !yes.includes(id)) {
      keep("needs_yes", item.reason);
      continue;
    }
    const first = (item.after ?? []).find((a) => !done.has(a));
    if (first) {
      keep("blocked", `${first} is still there`);
      continue;
    }
    const look = () => inspectTarget(target, { strict: true, only: id, links });
    let seen = look();
    let now = seen.items.find((i) => i.id === id);
    for (let t = 0; kind === "worktree" && item.after?.length && /^in use/.test(now?.reason ?? "") && t < LINGER_MS; t += 500) {
      pause(500);
      seen = look();
      now = seen.items.find((i) => i.id === id);
    }
    if (!now && ["container", "network", "volume"].includes(kind) && seen.notes.some((n) => n.startsWith("Docker"))) {
      keep("failed", "docker didn't answer");
      continue;
    }
    if (!now && ["network", "volume"].includes(kind) && docker(kind, "inspect", name).ok) {
      keep("changed", "its containers are gone, so nothing shows any more that it belongs to this folder");
      continue;
    }
    if (!now) {
      done.add(id);
      result.gone.push({ id, kind, name });
      continue;
    }
    if (now.verdict === "keep") {
      keep("changed", `since the report: ${now.reason}`);
      continue;
    }
    if (now.fingerprint !== item.fingerprint) {
      keep("changed", "it changed since the report");
      continue;
    }
    if (now.verdict === "yes" && !yes.includes(id)) {
      keep("changed", `it needs your yes now: ${now.reason}`);
      continue;
    }
    const r = REMOVE[kind](now, target);
    if (!r.ok) {
      keep(r.changed ? "changed" : "failed", r.note);
      continue;
    }
    done.add(id);
    result.removed.push({ id, kind, name, bytes: item.bytes ?? null, note: r.note });
    result.bytes_freed += item.bytes ?? 0;
  }
  result.ok = !result.kept.some((k) => ["changed", "failed"].includes(k.code));
  return result;
}

const LABEL = { remote: "remote branch" };
const title = (i) => i.kind === "stash" ? i.name : `${LABEL[i.kind] ?? i.kind} ${i.name}`;

/** At most three of a list, and how many more there are. */
const some = (list) => `${list.slice(0, 3).join(", ")}${list.length > 3 ? ` and ${list.length - 3} more` : ""}`;

export function reportText(r) {
  const lines = [`Cleanup report for ${r.target.kind} ${r.target.name} (${r.target.folder}). Nothing was changed.`];
  for (const [verdict, heading] of [["safe", "Safe to remove"], ["yes", "Needs your yes"], ["keep", "Stays"]]) {
    const items = r.items.filter((i) => i.verdict === verdict);
    if (!items.length) continue;
    lines.push("", `${heading}:`);
    for (const i of items) {
      lines.push(`- ${title(i)}${i.bytes === null ? "" : `, ${human(i.bytes)}`}: ${i.reason}.`);
      const f = i.facts;
      if (i.kind === "session") lines.push(`  State: ${f.status}.${f.unsent ? ` Unsent text: "${f.unsent}".` : ""}`);
      if (f.generated?.length) lines.push(`  Generated by the project's tools, not unsaved work: ${f.generated.join(", ")}.`);
      if (f.uncommitted?.length) lines.push(`  Not committed: ${some(f.uncommitted)}.`);
      if (f.ignored?.length) lines.push(`  Ignored by git, and a build won't recreate: ${some(f.ignored)}.`);
      if (f.commits?.length) lines.push(`  Not on ${r.base}: ${some(f.commits)}.`);
      if (verdict === "yes") lines.push(`  Its id: ${i.id}`);
    }
  }
  const s = r.summary;
  lines.push("", `${s.safe} safe to remove (about ${human(s.bytes_safe)}), ${s.yes} waiting for your yes (about ${human(s.bytes_yes)}), ${s.keep} staying.`);
  for (const n of r.notes) lines.push(`Note: ${n}`);
  return lines.join("\n");
}

export function runText(r) {
  const lines = [];
  if (r.removed.length) lines.push("Removed:", ...r.removed.map((i) => `- ${title(i)}${i.bytes === null ? "" : `, ${human(i.bytes)}`}: ${i.note}.`));
  if (r.gone.length) lines.push("Already gone:", ...r.gone.map((i) => `- ${title(i)}.`));
  if (r.kept.length) lines.push("Kept:", ...r.kept.map((i) => `- ${title(i)}: ${i.code === "needs_yes" ? "needs your yes; " : ""}${i.reason}.`));
  lines.push(`Freed about ${human(r.bytes_freed)}.`);
  return lines.join("\n");
}

const USAGE = `usage: cleanup.mjs report session <name> | worktree <path> | project <name-or-path> [--save <file>] [--json]
       cleanup.mjs run <report-file> [--yes <id>]... [--json]
report changes nothing. run removes what the saved report calls safe, plus each id given with --yes.`;

export function main(argv = process.argv.slice(2)) {
  const json = argv.includes("--json");
  try {
    let values, positionals;
    try {
      ({ values, positionals } = parseArgs({
        args: argv,
        allowPositionals: true,
        options: { json: { type: "boolean" }, save: { type: "string" }, yes: { type: "string", multiple: true }, help: { type: "boolean", short: "h" } },
      }));
    } catch (e) {
      throw coded("usage", `${e.message}\n${USAGE}`);
    }
    if (values.help) return console.log(USAGE);
    const [cmd, a, b, extra] = positionals;
    if (cmd === "report" && a && b && !extra && !values.yes) {
      const r = report(resolveTarget(a, b));
      if (values.save) writeFileSync(values.save, `${JSON.stringify(r, null, 2)}\n`, { mode: 0o600 });
      return console.log(json ? JSON.stringify(r) : reportText(r));
    }
    if (cmd === "run" && a && !b && !values.save) {
      let plan;
      try {
        plan = JSON.parse(readFileSync(a === "-" ? 0 : a, "utf8"));
      } catch (e) {
        throw coded("bad_report", `couldn't read the report: ${e.message}`);
      }
      const r = run(plan, values.yes);
      console.log(json ? JSON.stringify(r) : runText(r));
      if (!r.ok) process.exitCode = 2;
      return;
    }
    throw coded("usage", USAGE);
  } catch (e) {
    if (json) console.log(JSON.stringify({ error: e.message, code: e.code ?? "failed" }));
    console.error(`error: ${e.message}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) main();
