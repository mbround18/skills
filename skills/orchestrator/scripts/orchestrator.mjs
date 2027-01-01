#!/usr/bin/env node
// Keeps one Claude Code session in the orchestrator role.
//
//   start   focus the running orchestrator, take the role here, or launch one
//   status  the other local sessions: name, folder, busy or idle, link
//   hook    called by the hooks in SKILL.md; reads the event on stdin
//
// Sessions come from Claude Code's own registry (~/.claude/sessions/<pid>.json).
// The role is a claim file naming the holder's pid and process start time, so
// a dead holder never blocks a new one and a reused pid is never mistaken for it.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { focusWindow } from "./focus.mjs";

export const ROLE = "orchestrator";
const skillDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export function paths(env = process.env) {
  const home = env.HOME || homedir();
  return {
    home: env.ORCHESTRATOR_HOME || join(home, "development"),
    sessions: join(env.CLAUDE_CONFIG_DIR || join(home, ".claude"), "sessions"),
    claim: join(env.XDG_STATE_HOME || join(home, ".local", "state"), "orchestrator", "claim.json"),
  };
}

/** Parent pid and start time from /proc/<pid>/stat; the command name in it may hold spaces. */
export function procInfo(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const f = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return { ppid: Number(f[1]), start: f[19] };
  } catch {
    return null;
  }
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/** Sessions whose process is still the one that registered. */
export function liveSessions(dir, proc = procInfo) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => /^\d+\.json$/.test(f))
    .map((f) => readJson(join(dir, f)))
    .filter((s) => s?.pid && proc(s.pid)?.start === String(s.procStart));
}

/** The session this process runs inside: the nearest ancestor that is one. */
export function ownSession(sessions, pid = process.pid, proc = procInfo) {
  for (let p = pid; p > 1; p = proc(p)?.ppid ?? 0) {
    const hit = sessions.find((s) => s.pid === p);
    if (hit) return hit;
  }
  return undefined;
}

/** Whether this process runs under the claim's holder. Unlike the registry, still true while the session ends. */
export function underClaim(claim, pid = process.pid, proc = procInfo) {
  if (!claim?.pid || proc(claim.pid)?.start !== claim.procStart) return false;
  for (let p = pid; p > 1; p = proc(p)?.ppid ?? 0) if (p === claim.pid) return true;
  return false;
}

const holds = (claim, s) => Boolean(claim && s) && claim.pid === s.pid && claim.procStart === String(s.procStart);

/** The claim's holder, else an interactive session carrying the name (just launched, or resumed). */
export function findOrchestrator(sessions, claim) {
  return sessions.find((s) => holds(claim, s)) ?? sessions.find((s) => s.name === ROLE && s.kind === "interactive");
}

export function sameDir(a, b) {
  const real = (p) => {
    try {
      return realpathSync(p);
    } catch {
      return resolve(p);
    }
  };
  return real(a) === real(b);
}

/** What `start` should do: "self", "focus", "claim" or "launch". */
export function decide({ sessions, claim, own, home }) {
  const current = findOrchestrator(sessions, claim);
  if (current) return { action: own && current.pid === own.pid ? "self" : "focus", session: current };
  return own && sameDir(own.cwd, home) ? { action: "claim", session: own } : { action: "launch" };
}

/** Takes the role. False when another live session got there first. */
export function takeClaim(file, own, sessions) {
  mkdirSync(dirname(file), { recursive: true });
  const body = JSON.stringify({ pid: own.pid, procStart: String(own.procStart), titled: own.name === ROLE });
  for (let i = 0; i < 2; i++) {
    try {
      writeFileSync(file, body, { flag: "wx" });
      return true;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      const claim = readJson(file);
      if (holds(claim, own)) return true;
      if (sessions.some((s) => holds(claim, s))) return false;
      rmSync(file, { force: true });
    }
  }
  return false;
}

export function sessionUrl(s) {
  return s.bridgeSessionId ? `https://claude.ai/code/${s.bridgeSessionId}` : undefined;
}

export function describe(s) {
  return [s.name ?? `pid ${s.pid}`, s.cwd, s.status, sessionUrl(s)].filter(Boolean).join(" · ");
}

export function roster(sessions, own) {
  return sessions.filter((s) => s.pid !== own?.pid).map(describe);
}

/** launch-project's script: beside this skill, or installed. */
export function launcher(env = process.env) {
  const rel = join("launch-project", "scripts", "launch.mjs");
  return [join(skillDir, "..", rel), join(env.HOME || homedir(), ".claude", "skills", rel)].find((p) => existsSync(p));
}

/** The tmux session whose pane runs `pid`, and how many windows show it. */
function tmuxOf(pid, tmux) {
  const r = tmux(["list-panes", "-a", "-F", "#{pane_pid}\t#{session_name}\t#{session_attached}"]);
  if (r.status !== 0) return undefined;
  const panes = r.stdout.trim().split("\n").map((l) => l.split("\t"));
  for (let p = pid; p > 1; p = procInfo(p)?.ppid ?? 0) {
    const hit = panes.find(([pane]) => Number(pane) === p);
    if (hit) return { name: hit[1], attached: Number(hit[2]) > 0 };
  }
  return undefined;
}

/** Lets the terminal window carry the session's title, so it can be found by it later. */
function passTitle(tmux, name) {
  tmux(["set-option", "-t", `=${name}:`, "set-titles", "on"]);
  tmux(["set-option", "-t", `=${name}:`, "set-titles-string", "#{pane_title}"]);
}

async function bringToFront(s) {
  const lib = launcher();
  const { tmux, openWindow } = lib ? await import(pathToFileURL(lib).href) : {};
  const pane = tmux && tmuxOf(s.pid, tmux);
  let why = "its terminal window is closed";
  if (!pane || pane.attached) {
    if (pane) passTitle(tmux, pane.name);
    const r = await focusWindow([ROLE, s.name].filter(Boolean));
    if (r.ok) return "focused: its window is in front";
    why = r.reason;
  }
  // A tmux session can simply be shown in a new window; -d closes the old one.
  if (pane && openWindow) {
    const bin = openWindow(s.cwd, ["tmux", "attach-session", "-d", "-t", `=${pane.name}`]);
    if (bin) return `focused: reopened in a new ${bin} window`;
  }
  return `not focused: ${why}`;
}

async function launch(p) {
  const lib = launcher();
  if (!lib) throw new Error("the launch-project skill isn't installed, and it is what opens sessions");
  mkdirSync(dirname(p.claim), { recursive: true });
  const prompt = join(dirname(p.claim), "first-prompt.txt");
  writeFileSync(prompt, `/${ROLE}\n`);
  const r = spawnSync(process.execPath, [lib, p.home, "--session-name", ROLE, "--prompt-file", prompt], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(r.stderr.trim() || "launch failed");
  const { tmux } = await import(pathToFileURL(lib).href);
  passTitle(tmux, ROLE);
  return r.stdout.trim();
}

async function start(p) {
  const sessions = liveSessions(p.sessions);
  const own = ownSession(sessions);
  const { action, session } = decide({ sessions, claim: readJson(p.claim), own, home: p.home });
  if (action === "focus") return ["role: elsewhere", describe(session), await bringToFront(session)];
  if (action === "launch") return ["role: launched", await launch(p)];
  if (!takeClaim(p.claim, own, sessions)) return ["role: elsewhere", "another session took the role a moment ago; run /orchestrator again"];
  const others = roster(sessions, own);
  return ["role: yours", `launcher: ${launcher() ?? "missing (install the launch-project skill)"}`, "other local sessions:", ...(others.length ? others : ["none"])];
}

/**
 * Acts on one hook event. Invoking /orchestrator arms the hooks in whichever
 * session ran it, so anywhere but under the claim's holder this does nothing.
 */
function hook(p) {
  const event = JSON.parse(readFileSync(0, "utf8")).hook_event_name;
  const claim = readJson(p.claim);
  if (!underClaim(claim)) return;
  if (event === "SessionEnd") rmSync(p.claim, { force: true });
  // Once only: a later /rename by the user stands.
  if (event !== "UserPromptSubmit" || claim.titled) return;
  writeFileSync(p.claim, JSON.stringify({ ...claim, titled: true }));
  console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: event, sessionTitle: ROLE } }));
}

export async function main(argv = process.argv.slice(2)) {
  const p = paths();
  if (argv[0] === "hook") {
    // A broken hook must never get in the way of a prompt.
    try {
      hook(p);
    } catch {}
  } else if (argv[0] === "start") {
    // Always exits 0: SKILL.md runs this inline, and a failure there would hide the message.
    try {
      console.log((await start(p)).join("\n"));
    } catch (e) {
      console.log(`role: error\n${e.message}`);
    }
  } else if (argv[0] === "status") {
    const sessions = liveSessions(p.sessions);
    const current = findOrchestrator(sessions, readJson(p.claim));
    console.log(`${ROLE}: ${current ? describe(current) : "none"}`);
    for (const line of roster(sessions, current)) console.log(line);
  } else {
    console.error("usage: orchestrator.mjs start | status | hook");
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) await main();
