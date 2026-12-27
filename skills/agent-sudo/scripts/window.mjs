#!/usr/bin/env node
// The side the person sees. Reads the request once, shows it, and runs that
// same in-memory copy after a typed "y", so the file can't be swapped
// between reading and running.

import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { hostname, userInfo } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { stripVTControlCharacters } from "node:util";
import { pathToFileURL } from "node:url";

import { display, targetHost, visible } from "./policy.mjs";

export const MAX_PLAN = 40;
const MAX_OUTPUT = 20_000;
const CLOSE_AFTER_MS = 30_000;
const KILL_AFTER_MS = 3_000;
const DRAIN_MS = 1_000;
// From the 256-colour set: apart from each other, readable on dark and light.
const HOST_COLORS = [31, 35, 37, 64, 70, 97, 99, 130, 133, 136, 162, 166, 168, 172, 29, 63, 107, 141, 173, 204, 74, 103, 143];

/** Whoever creates the claim first decides: the window to run it, or the agent's side to call it off. */
export function claim(dir, who) {
  try {
    writeFileSync(join(dir, "claim"), who, { flag: "wx", mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

export function writeResult(dir, result) {
  try {
    const tmp = join(dir, "result.tmp");
    writeFileSync(tmp, JSON.stringify(result), { mode: 0o600 });
    renameSync(tmp, join(dir, "result.json"));
  } catch {
    /* the agent's side has gone; nobody to tell */
  }
}

/** The text of the window. The command comes last, right above the question. */
export function render(req, { host = hostname(), user = userInfo().username } = {}) {
  const lines = [
    "",
    req.asMe
      ? `  An agent wants to run a command as you (${user}). It may ask for a password itself.`
      : "  An agent wants to run a command as ROOT.",
    "",
    `  Its reason:  ${visible(req.reason)}`,
    `  Machine:     ${visible(host)}`,
    `  Folder:      ${visible(req.cwd)}`,
    `  Output:      ${req.shareOutput ? "SHARED with the agent" : "stays in this window; the agent only gets the exit code"}`,
  ];
  if (req.runLimit) lines.push(`  Time limit:  gives up ${req.runLimit} seconds after your yes`);
  for (const n of req.notes ?? []) lines.push(`  Careful:     ${visible(n)}`);
  if (req.plan) {
    lines.push("", "  make says it will run:", "");
    for (const l of req.plan.slice(0, MAX_PLAN)) lines.push(`    ${visible(l)}`);
    if (req.plan.length > MAX_PLAN) lines.push(`    ... and ${req.plan.length - MAX_PLAN} more lines not shown`);
  }
  if (/[^\x20-\x7e]/.test(display(req.argv))) lines.push("", "  Careful:     the command has non-English letters, which can look like other ones");
  lines.push("", "  Command:", "", `    ${visible(display(req.argv))}`, "");
  return lines.join("\n");
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Resolves to the typed line, or null for Ctrl-C, Ctrl-D or `gone()` turning true. */
function question(prompt, gone = () => false) {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    let answer = null;
    const timer = setInterval(() => gone() && rl.close(), 250);
    rl.on("SIGINT", () => rl.close());
    rl.on("close", () => {
      clearInterval(timer);
      resolve(answer);
    });
    rl.question(prompt, (a) => {
      answer = a;
      rl.close();
    });
  });
}

/**
 * Puts "12:34:56 host: " in front of every line. Text passes through as it
 * arrives, so a prompt without a newline still shows at once.
 */
export function linePrefixer(host, { color = true, now = () => new Date() } = {}) {
  const hash = [...host].reduce((h, c) => (h * 31 + c.codePointAt(0)) >>> 0, 0);
  const paint = (code, end, text) => (color ? `\x1b[${code}m${text}\x1b[${end}m` : text);
  const prefix = () => `${paint(2, 22, now().toTimeString().slice(0, 8))} ${paint(`38;5;${HOST_COLORS[hash % HOST_COLORS.length]}`, 39, `${host}:`)} `;
  let lineStart = true;
  return (chunk) =>
    chunk.replace(/[\r\n]|[^\r\n]+/g, (text) => {
      const start = lineStart;
      lineStart = text === "\r" || text === "\n";
      return start && !lineStart ? prefix() + text : text;
    });
}

function run(req) {
  return new Promise((resolve) => {
    const [cmd, ...args] = req.argv;
    // sudo prompts on /dev/tty, so piping the output never touches the password.
    // Ansible drops its colours when its output is piped, unless told not to.
    const env = req.plain || process.env.NO_COLOR ? process.env : { ANSIBLE_FORCE_COLOR: "true", ...process.env };
    const prefix = req.plain ? (s) => s : linePrefixer(visible(targetHost(req.argv) ?? hostname()), { color: !process.env.NO_COLOR });
    const child = spawn(cmd, args, { cwd: req.cwd, stdio: req.shareOutput || !req.plain ? ["inherit", "pipe", "pipe"] : "inherit", env });
    let output = "";
    const keep = (to) => (chunk) => {
      to.write(prefix(chunk));
      output = (output + chunk).slice(-MAX_OUTPUT * 2);
    };
    child.stdout?.setEncoding("utf8").on("data", keep(process.stdout));
    child.stderr?.setEncoding("utf8").on("data", keep(process.stderr));
    let limit;
    if (req.runLimit) {
      limit = setTimeout(() => {
        // Best effort: a root command can't be signalled from here, but it is
        // hung up on when this window closes.
        child.kill("SIGTERM");
        setTimeout(() => child.kill("SIGKILL"), KILL_AFTER_MS).unref();
        resolve({ status: "interrupted", error: `gave up after ${req.runLimit} seconds; the command had not finished` });
      }, req.runLimit * 1000);
    }
    child.on("error", (e) => resolve({ status: "error", error: `couldn't start it: ${e.message}` }));
    // "close" waits for the pipes, which something left in the background
    // (ssh's ControlPersist) can hold open long after the command is done.
    child.on("exit", (...ended) => setTimeout(done, DRAIN_MS, ...ended));
    child.on("close", (...ended) => done(...ended));
    const done = (exitCode, signal) => {
      clearTimeout(limit);
      const result = { status: "ran", exitCode, signal };
      if (req.shareOutput) result.output = stripVTControlCharacters(output).slice(-MAX_OUTPUT);
      resolve(result);
    };
  });
}

async function main(dir) {
  let req;
  try {
    req = JSON.parse(readFileSync(join(dir, "request.json"), "utf8"));
  } catch {
    console.log("This request has expired. You can close this window.");
    return;
  }
  writeFileSync(join(dir, "window.pid"), String(process.pid), { mode: 0o600 });

  let running = false;
  let closeAt = Infinity;
  const finish = (result) => writeResult(dir, result);
  for (const s of ["SIGHUP", "SIGTERM"]) {
    process.on(s, () => {
      finish({ status: running ? "interrupted" : "declined" });
      process.exit(1);
    });
  }
  process.on("SIGINT", () => {}); // Ctrl-C is for the command, not for this wrapper

  const gone = () => !existsSync(join(dir, "request.json")) || existsSync(join(dir, "claim")) || !alive(req.pid);
  process.stdout.write("\x1b[2J\x1b[H\x1b]0;agent-sudo\x07");
  console.log(render(req));
  const answer = await question('  Run it? [y/N] ', gone);

  if (!/^y(es)?$/i.test(answer?.trim() ?? "")) {
    const expired = answer === null && gone();
    if (!expired) finish({ status: "declined" });
    console.log(expired ? "\n\n  The agent stopped waiting. Nothing was run." : "\n\n  Cancelled. Nothing was run.");
  } else if (gone() || !claim(dir, "window")) {
    console.log("\n  The agent stopped waiting. Nothing was run.");
  } else {
    running = true;
    console.log("");
    const result = await run(req);
    if (req.asMe) spawnSync("sudo", ["-k"], { stdio: "ignore" }); // forget a password the command had sudo remember
    running = false;
    finish(result);
    if (result.status === "interrupted") closeAt = Date.now() + CLOSE_AFTER_MS;
    console.log(`\n  ${result.error ?? (result.signal ? `Stopped by ${result.signal}.` : `Finished with exit code ${result.exitCode}.`)}`);
  }
  await question(`  Press Enter to close this window${closeAt < Infinity ? ", or it closes itself in 30 seconds" : ""}. `, () => Date.now() > closeAt);
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  await main(process.argv[2]);
  process.exit(0);
}
