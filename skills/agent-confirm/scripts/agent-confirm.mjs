#!/usr/bin/env node
// agent-confirm: an agent asks the person a question (a yes/no, or a choice)
// on a one-time page in their own browser, and waits for the answer. The
// answer is printed as one JSON line on stdout. No answer (timeout,
// dismissed, interrupted) is printed as {"answer":null,"reason":…} with a
// non-zero exit, so silence can never be read as consent.
//
// Exit codes: 0 answered, 1 error, 2 usage, 3 no answer.

import { spawn } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { PortalError, serve } from "./portal.mjs";

export const EXIT = { ANSWERED: 0, ERROR: 1, USAGE: 2, NO_ANSWER: 3 };
export const VERSION = "1.0.0";

const MAX_TIMEOUT_S = 7 * 24 * 3600;
const MAX_OPTIONS = 50;
const MAX_LABEL = 200;
const MAX_TITLE = 200;
const MAX_DESCRIPTION = 50_000;
export const DEFAULT_OPTIONS = Object.freeze(["Accept", "Reject"]);

const USAGE = `agent-confirm ${VERSION}
Ask the person a question on a one-time page in their browser and wait for
the answer.

Usage:
  agent-confirm --title TEXT [--description TEXT | --description-file FILE]
                [--option LABEL ... | --options-json JSON]
                [--multi] [--other] [--timeout SECONDS] [options]

  --title TEXT            the question (required)
  --description TEXT      context; rendered as safe Markdown (--plain: as text)
  --description-file F    read the description from a file (- for stdin)
  --plain                 show the description as plain text
  --option LABEL          an option, repeatable (default: Accept, Reject)
  --options-json JSON     options as JSON: ["A","B"] or
                          [{"label":"A","description":"…","recommended":true}]
  --multi                 the person may pick several
  --other                 add "Something else" with a free-text box
  --timeout SECONDS       how long to wait (default 600, at most 7 days)
  --no-open               don't open the browser; just print the URL
  --notify                also send a desktop notification with the URL
  --port N                port to listen on (default: a free one)

stdout: one JSON line.
  answered:  {"answer":"Accept","choices":["Accept"],"other":null}
  no answer: {"answer":null,"reason":"timeout"}   (or dismissed, interrupted)
stderr: "url: http://127.0.0.1:PORT/TOKEN" and progress notes.
Exit: 0 answered, 1 error, 2 usage, 3 no answer (never treat as a yes).`;

export class UsageError extends Error {
  name = "UsageError";
}

/** Normalises the options from --option or --options-json. */
export function parseOptions({ option = [], optionsJson = null, multi = false, other = false } = {}) {
  if (option.length > 0 && optionsJson !== null) throw new UsageError("use --option or --options-json, not both");
  let raw;
  if (optionsJson !== null) {
    try {
      raw = JSON.parse(optionsJson);
    } catch (e) {
      throw new UsageError(`--options-json isn't valid JSON: ${e.message}`);
    }
    if (!Array.isArray(raw)) throw new UsageError("--options-json must be a JSON array");
  } else {
    raw = option.length > 0 ? option : DEFAULT_OPTIONS;
  }

  const options = raw.map((item, i) => {
    const where = `option ${i + 1}`;
    let o;
    if (typeof item === "string") o = { label: item };
    else if (item && typeof item === "object" && !Array.isArray(item)) {
      const unknown = Object.keys(item).filter((k) => !["label", "description", "recommended"].includes(k));
      if (unknown.length) throw new UsageError(`${where}: unknown field ${unknown.join(", ")} (label, description, recommended)`);
      o = item;
    } else throw new UsageError(`${where}: must be a string or an object with a label`);
    if (typeof o.label !== "string" || !o.label.trim()) throw new UsageError(`${where}: needs a non-empty label`);
    const label = o.label.trim();
    if (label.length > MAX_LABEL) throw new UsageError(`${where}: label is over ${MAX_LABEL} characters`);
    if (o.description !== undefined && o.description !== null && typeof o.description !== "string") {
      throw new UsageError(`${where}: description must be a string`);
    }
    if (o.recommended !== undefined && typeof o.recommended !== "boolean") throw new UsageError(`${where}: recommended must be true or false`);
    const description = o.description?.trim() || null;
    if (description && description.length > 2000) throw new UsageError(`${where}: description is over 2000 characters`);
    return { label, description, recommended: o.recommended === true };
  });

  if (options.length === 0 && !other) throw new UsageError("give at least one option, or --other for a typed answer");
  if (options.length > MAX_OPTIONS) throw new UsageError(`at most ${MAX_OPTIONS} options`);
  const seen = new Set();
  for (const o of options) {
    const key = o.label.toLowerCase();
    if (seen.has(key)) throw new UsageError(`two options are both labelled "${o.label}"`);
    seen.add(key);
  }
  if (!multi && options.filter((o) => o.recommended).length > 1) throw new UsageError("only one option can be recommended without --multi");
  return options;
}

export function parseCli(argv, { stdin = () => readFileSync(0, "utf8") } = {}) {
  let v;
  try {
    v = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      options: {
        title: { type: "string" },
        description: { type: "string" },
        "description-file": { type: "string" },
        plain: { type: "boolean", default: false },
        option: { type: "string", multiple: true, default: [] },
        "options-json": { type: "string" },
        multi: { type: "boolean", default: false },
        other: { type: "boolean", default: false },
        timeout: { type: "string", default: "600" },
        "no-open": { type: "boolean", default: false },
        notify: { type: "boolean", default: false },
        port: { type: "string", default: "0" },
        help: { type: "boolean", short: "h", default: false },
        version: { type: "boolean", short: "V", default: false },
      },
    }).values;
  } catch (e) {
    throw new UsageError(e.message);
  }
  if (v.help) return { command: "help" };
  if (v.version) return { command: "version" };

  const title = v.title?.trim();
  if (!title) throw new UsageError("--title is required");
  if (title.length > MAX_TITLE) throw new UsageError(`--title is over ${MAX_TITLE} characters`);
  if (v.description !== undefined && v["description-file"] !== undefined) {
    throw new UsageError("use --description or --description-file, not both");
  }
  let description = v.description ?? null;
  if (v["description-file"] !== undefined) {
    const file = v["description-file"];
    try {
      description = file === "-" ? stdin() : readFileSync(file, "utf8");
    } catch (e) {
      throw new UsageError(`--description-file ${file}: ${e.code ?? e.message}`);
    }
  }
  description = description?.trim() || null;
  if (description && description.length > MAX_DESCRIPTION) throw new UsageError(`the description is over ${MAX_DESCRIPTION} characters`);

  const options = parseOptions({ option: v.option, optionsJson: v["options-json"] ?? null, multi: v.multi, other: v.other });

  const timeout = Number(v.timeout);
  // setTimeout fires at once past 2^31-1 ms, so cap well inside it.
  if (!(timeout > 0 && timeout <= MAX_TIMEOUT_S)) throw new UsageError(`--timeout is seconds, above 0 and at most ${MAX_TIMEOUT_S}`);
  const port = Number(v.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new UsageError("--port is 0–65535");

  return {
    command: "ask",
    spec: { title, description, plain: v.plain, options, multi: v.multi, other: v.other },
    timeoutMs: Math.round(timeout * 1000),
    port,
    open: !v["no-open"] && !process.env.AGENT_CONFIRM_NO_OPEN,
    notify: v.notify,
  };
}

/** The one stdout line for an outcome. */
export function outcomeJson(outcome) {
  if (outcome.answered) return JSON.stringify({ answer: outcome.answer, choices: outcome.choices, other: outcome.other });
  return JSON.stringify({ answer: null, reason: outcome.reason });
}

function launch(cmd, args) {
  try {
    const child = spawn(cmd, args, { stdio: "ignore", detached: true });
    child.on("error", () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

/** Opens the URL in the default browser. Arguments go as argv, never through a shell. */
export function openBrowser(url, platform = process.platform, env = process.env) {
  if (platform === "darwin") return launch("open", [url]);
  if (platform === "win32") return launch("rundll32", ["url.dll,FileProtocolHandler", url]);
  if (!env.DISPLAY && !env.WAYLAND_DISPLAY) return false;
  return launch("xdg-open", [url]);
}

function warn(line) {
  process.stderr.write(`agent-confirm: ${line}\n`);
}

/**
 * Asks and waits. `prompt(spec, opts)` is the web page by default; tests
 * may pass their own. Resolves with the outcome.
 */
export async function ask(opts, { prompt = webPrompt } = {}) {
  return prompt(opts.spec, opts);
}

async function webPrompt(spec, opts) {
  const portal = serve({
    spec,
    port: opts.port,
    timeoutMs: opts.timeoutMs,
    announce: (url) => {
      process.stderr.write(`url: ${url}\n`);
      const opened = opts.open && openBrowser(url);
      if (opts.notify) launch("notify-send", ["--app-name=agent-confirm", `Question: ${spec.title}`, url]);
      warn(`${opened ? "opened in your browser; " : ""}waiting up to ${Math.round(opts.timeoutMs / 1000)}s for an answer`);
    },
  });
  const stop = () => portal.close("interrupted");
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  process.once("SIGHUP", stop);
  try {
    return await portal.result;
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    process.off("SIGHUP", stop);
  }
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  // A reader that hangs up (| head) mustn't crash us.
  process.stdout.on("error", () => {});
  const say = (line) => process.stdout.write(`${line}\n`);
  let opts;
  try {
    opts = parseCli(argv);
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    warn(`${e.message}\n\n${USAGE}`);
    say(JSON.stringify({ answer: null, reason: "usage", error: e.message }));
    return EXIT.USAGE;
  }
  if (opts.command === "help") {
    say(USAGE);
    return EXIT.ANSWERED;
  }
  if (opts.command === "version") {
    say(VERSION);
    return EXIT.ANSWERED;
  }
  try {
    const outcome = await ask(opts, deps);
    say(outcomeJson(outcome));
    if (!outcome.answered) warn(`no answer (${outcome.reason}); this is not a yes`);
    return outcome.answered ? EXIT.ANSWERED : EXIT.NO_ANSWER;
  } catch (e) {
    const message = e instanceof PortalError ? e.message : `${e.name}: ${e.message}`;
    warn(message);
    say(JSON.stringify({ answer: null, reason: "error", error: message }));
    return EXIT.ERROR;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = await main();
}
