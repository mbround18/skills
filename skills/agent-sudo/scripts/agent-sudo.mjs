#!/usr/bin/env node
// agent-sudo: an agent asks for one simple command that needs the person's
// password. A terminal window shows the exact command; the person types
// "y" and then their password there. The agent never sees the password and
// gets back one JSON line.

import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { Refused, check, display, runLimit } from "./policy.mjs";
import { openWindow } from "./terminal.mjs";
import { claim } from "./window.mjs";

export const EXIT = { OK: 0, ERROR: 1, REFUSED: 2, NOT_APPROVED: 3, FAILED: 4, UNKNOWN: 5 };
const WINDOW = fileURLToPath(new URL("./window.mjs", import.meta.url));

const USAGE = `agent-sudo: run one simple command that needs the person's password, in a
terminal window that shows it in full and waits for their yes.

Usage: agent-sudo --reason TEXT [options] -- PROGRAM [ARG ...]

  --reason TEXT      why it's needed, one line (required)
  --as-me            run as the person, not root, for a tool that asks for a
                     password itself (make, ansible, ssh). For make, the
                     window also lists the commands it would run
  --cwd DIR          folder to run in (default: the current one)
  --share-output     also return the output; the window says so
  --timeout SECONDS  how long to wait for the yes (default 570)
  --run-limit SECONDS
                     once approved, give up on the command after this long.
                     Default: 300 for one that restarts a machine, which may
                     never come back; no limit for anything else
  --plain            don't put the time and machine in front of each output
                     line; for a command that draws on the screen
  --check            only check the request; opens no window, runs nothing

stdout: one JSON line, {"status":"ran","exitCode":0,"signal":null}.
Exit: 0 ran and succeeded, 1 error, 2 refused (not a simple command),
3 not approved, 4 ran and failed, 5 started but the outcome is unknown.`;

export function parseCli(argv) {
  const split = argv.indexOf("--");
  const command = split < 0 ? [] : argv.slice(split + 1);
  let v;
  try {
    v = parseArgs({
      args: split < 0 ? argv : argv.slice(0, split),
      options: {
        reason: { type: "string" },
        "as-me": { type: "boolean", default: false },
        cwd: { type: "string", default: "." },
        "share-output": { type: "boolean", default: false },
        timeout: { type: "string", default: "570" },
        "run-limit": { type: "string" },
        plain: { type: "boolean", default: false },
        check: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    }).values;
  } catch (e) {
    throw new Refused(split < 0 ? `put the command after --. ${e.message}` : e.message);
  }
  if (v.help) return { help: true };
  const timeout = Number(v.timeout);
  if (!(timeout > 0 && timeout <= 86400)) throw new Refused("--timeout is seconds, above 0 and at most 86400");
  const limit = v["run-limit"] === undefined ? undefined : Number(v["run-limit"]);
  if (limit !== undefined && !(limit > 0 && limit <= 86400)) throw new Refused("--run-limit is seconds, above 0 and at most 86400");
  const cwd = resolve(v.cwd);
  if (!existsSync(cwd) || !statSync(cwd).isDirectory()) throw new Refused(`no such folder: ${cwd}`);
  return { command, reason: v.reason, asMe: v["as-me"], cwd, shareOutput: v["share-output"], timeoutMs: timeout * 1000, runLimit: limit, plain: v.plain, check: v.check };
}

/** What `make` would run. Detached, so nothing it starts can prompt on a terminal. */
export function makePlan([make, ...args], cwd) {
  return new Promise((done) => {
    const child = spawn(make, ["-n", ...args], { cwd, detached: true, stdio: ["ignore", "pipe", "pipe"], timeout: 15_000 });
    let out = "";
    for (const s of [child.stdout, child.stderr]) s.setEncoding("utf8").on("data", (c) => (out = (out + c).slice(0, 100_000)));
    child.on("error", (e) => done([`(couldn't list them: ${e.message})`]));
    child.on("close", (code) => {
      const lines = out.trimEnd().split("\n").filter(Boolean);
      done(code === 0 ? lines : [...lines, "(make failed while listing its commands, so this may be incomplete)"]);
    });
  });
}

const read = (file) => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
};

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Shows the request in a window and waits for the outcome. `open` is replaceable for tests. */
export async function ask(request, { timeoutMs, startMs = 20_000, open = openWindow } = {}) {
  // 0700, and in RAM where there is a runtime dir.
  const dir = mkdtempSync(join(process.env.XDG_RUNTIME_DIR || tmpdir(), "agent-sudo-"));
  const callOff = () => claim(dir, "agent");
  const onSignal = () => {
    const calledOff = callOff();
    console.log(JSON.stringify(calledOff ? { status: "timeout", error: "interrupted while waiting" } : { status: "interrupted" }));
    rmSync(dir, { recursive: true, force: true });
    process.exit(calledOff ? EXIT.NOT_APPROVED : EXIT.UNKNOWN);
  };
  for (const s of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(s, onSignal);

  try {
    writeFileSync(join(dir, "request.json"), JSON.stringify({ ...request, pid: process.pid }), { mode: 0o600 });
    if (!open([process.execPath, WINDOW, dir], dir)) {
      return { status: "error", error: "no desktop terminal here; ask the person to run it themselves", command: display(request.argv) };
    }
    const started = Date.now();
    for (;;) {
      const pid = Number(read(join(dir, "window.pid")));
      const closed = pid > 0 && !alive(pid);
      // Read after the liveness check, so a result written just before exit isn't missed.
      const result = read(join(dir, "result.json"));
      if (result) return JSON.parse(result);
      if (closed) return { status: callOff() ? "declined" : "interrupted" };
      const waited = Date.now() - started;
      if (!pid && waited > startMs && callOff()) return { status: "error", error: "the terminal window didn't open", command: display(request.argv) };
      if (waited > timeoutMs && callOff()) return { status: "timeout" };
      await sleep(200);
    }
  } finally {
    for (const s of ["SIGINT", "SIGTERM", "SIGHUP"]) process.off(s, onSignal);
    rmSync(dir, { recursive: true, force: true });
  }
}

export function exitCode(result) {
  if (result.status === "ran") return result.exitCode === 0 ? EXIT.OK : EXIT.FAILED;
  return { declined: EXIT.NOT_APPROVED, timeout: EXIT.NOT_APPROVED, interrupted: EXIT.UNKNOWN, refused: EXIT.REFUSED }[result.status] ?? EXIT.ERROR;
}

async function main(argv) {
  const opts = parseCli(argv);
  if (opts.help) {
    console.log(USAGE);
    return EXIT.OK;
  }
  if (process.platform !== "linux") throw new Error("agent-sudo only supports Linux");
  if (process.getuid() === 0) throw new Error("this is already running as root, so there's nobody to ask");
  const { argv: run, notes } = check(opts);
  const request = { argv: run, notes, reason: opts.reason.trim(), cwd: opts.cwd, asMe: opts.asMe, shareOutput: opts.shareOutput, runLimit: runLimit(run, opts.runLimit), plain: opts.plain };
  if (opts.asMe && /^g?make$/.test(basename(run[0]))) request.plan = await makePlan(run, opts.cwd);
  if (opts.check) {
    console.log(JSON.stringify({ status: "ok", command: display(run), notes, plan: request.plan, runLimit: request.runLimit }));
    return EXIT.OK;
  }

  process.stderr.write(`agent-sudo: waiting for the person to approve: ${display(run)}\n`);
  const result = await ask(request, { timeoutMs: opts.timeoutMs });
  if (result.status === "ran" && result.exitCode === 1 && !opts.asMe) result.note = "sudo also exits 1 when the password was wrong";
  console.log(JSON.stringify(result));
  return exitCode(result);
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (e) {
    const refused = e instanceof Refused;
    console.log(JSON.stringify({ status: refused ? "refused" : "error", error: e.message }));
    process.exitCode = refused ? EXIT.REFUSED : EXIT.ERROR;
  }
}
