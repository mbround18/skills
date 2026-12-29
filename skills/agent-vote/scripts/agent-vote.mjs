#!/usr/bin/env node
// agent-vote: an agent shows the person pictures, videos or site mockups in
// a gallery in their own browser, and waits for their thumbs up and down.
// The votes are printed as one JSON line on stdout. No answer (timeout,
// dismissed, interrupted) is printed as {"votes":null,"reason":…} with a
// non-zero exit, so silence can never be read as a vote.
//
// Exit codes: 0 answered, 1 error, 2 usage, 3 no answer.

import { spawn } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { parseGallery, probeMockups, UsageError } from "./gallery.mjs";
import { PortalError, serve } from "./portal.mjs";

export const EXIT = { ANSWERED: 0, ERROR: 1, USAGE: 2, NO_ANSWER: 3 };
export const VERSION = "1.0.0";
const MAX_TIMEOUT_S = 7 * 24 * 3600;

const USAGE = `agent-vote ${VERSION}
Show the person images, videos or site mockups in a gallery in their browser
and wait for their thumbs up and down.

Usage:
  agent-vote --title TEXT [--description TEXT] [--reference FILE ...]
             [--question TEXT] [options] FILE|FOLDER|URL ...
  agent-vote --gallery FILE [options]

  --title TEXT         what to vote on (required without --gallery)
  --description TEXT   context, as plain text
  --reference FILE     shown beside the candidates, repeatable
  --question TEXT      an overall yes/no question at the end
  --gallery FILE       the whole gallery as JSON (- for stdin): groups,
                       references, captions, ids. Paths in it are relative to
                       that file, or to the current folder for stdin.
  --timeout SECONDS    how long to wait (default 1800, at most 7 days)
  --no-open            don't open the browser; just print the URL
  --notify             also send a desktop notification with the URL
  --port N             port to listen on (default: a free one)

stdout: one JSON line.
  answered:  {"votes":[{"id":"a.png","vote":"up","note":null}],
              "counts":{"up":1,"down":0,"unvoted":0},"overall":null}
  no answer: {"votes":null,"reason":"timeout"}   (or dismissed, interrupted)
stderr: "url: http://127.0.0.1:PORT/TOKEN" and progress notes.
Exit: 0 answered, 1 error, 2 usage, 3 no answer (never a vote or a yes).`;

export function parseCli(argv, { stdin = () => readFileSync(0, "utf8"), cwd = process.cwd(), env = process.env } = {}) {
  let v;
  let positionals;
  try {
    ({ values: v, positionals } = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: true,
      options: {
        title: { type: "string" },
        description: { type: "string" },
        reference: { type: "string", multiple: true },
        question: { type: "string" },
        gallery: { type: "string" },
        timeout: { type: "string", default: "1800" },
        "no-open": { type: "boolean", default: false },
        notify: { type: "boolean", default: false },
        port: { type: "string", default: "0" },
        help: { type: "boolean", short: "h", default: false },
        version: { type: "boolean", short: "V", default: false },
      },
    }));
  } catch (e) {
    throw new UsageError(e.message);
  }
  if (v.help) return { command: "help" };
  if (v.version) return { command: "version" };

  const timeout = Number(v.timeout);
  // setTimeout fires at once past 2^31-1 ms, so cap well inside it.
  if (!(timeout > 0 && timeout <= MAX_TIMEOUT_S)) throw new UsageError(`--timeout is seconds, above 0 and at most ${MAX_TIMEOUT_S}`);
  const port = Number(v.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new UsageError("--port is 0–65535");

  let gallery;
  if (v.gallery !== undefined) {
    if (positionals.length || [v.title, v.description, v.reference, v.question].some((x) => x !== undefined)) {
      throw new UsageError("--gallery describes everything; leave out the other gallery options and files");
    }
    let raw;
    try {
      raw = JSON.parse(v.gallery === "-" ? stdin() : readFileSync(resolve(cwd, v.gallery), "utf8"));
    } catch (e) {
      throw new UsageError(`--gallery ${v.gallery}: ${e instanceof SyntaxError ? `isn't valid JSON: ${e.message}` : (e.code ?? e.message)}`);
    }
    gallery = parseGallery(raw, v.gallery === "-" ? cwd : dirname(resolve(cwd, v.gallery)));
  } else {
    if (!v.title?.trim()) throw new UsageError("--title is required (or --gallery)");
    if (!positionals.length) throw new UsageError("name at least one file, folder or URL to vote on");
    gallery = parseGallery({ title: v.title, description: v.description, question: v.question, groups: [{ id: "all", reference: v.reference, items: positionals }] }, cwd);
    gallery.groups[0].id = null; // One unnamed group: the result doesn't mention it.
  }
  return { command: "vote", gallery, timeoutMs: Math.round(timeout * 1000), port, open: !v["no-open"] && !env.AGENT_VOTE_NO_OPEN, notify: v.notify };
}

/** The one stdout line for an outcome. */
export function outcomeJson({ answered, votes, counts, overall, reason }) {
  return JSON.stringify(answered ? { votes, counts, overall } : { votes: null, reason });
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
  process.stderr.write(`agent-vote: ${line}\n`);
}

async function vote(opts) {
  await probeMockups(opts.gallery);
  for (const { mockup: m } of opts.gallery.groups.flatMap((g) => [...g.reference, ...g.items])) {
    if (!m?.why) continue;
    const shown = Object.values(m.shots).some(Boolean) ? "showing its screenshot" : "give it a screenshot; for now it's only a link";
    warn(`${m.url} ${m.why === "refused" ? "doesn't allow being shown inside another page" : "didn't answer"}: ${shown}`);
  }
  const portal = serve({
    gallery: opts.gallery,
    port: opts.port,
    timeoutMs: opts.timeoutMs,
    announce: (url) => {
      process.stderr.write(`url: ${url}\n`);
      const opened = opts.open && openBrowser(url);
      if (opts.notify) launch("notify-send", ["--app-name=agent-vote", `Vote: ${opts.gallery.title}`, url]);
      warn(`${opened ? "opened in your browser; " : ""}waiting up to ${Math.round(opts.timeoutMs / 1000)}s for votes`);
    },
  });
  const stop = () => portal.close("interrupted");
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
  for (const s of signals) process.once(s, stop);
  try {
    return await portal.result;
  } finally {
    for (const s of signals) process.off(s, stop);
  }
}

export async function main(argv = process.argv.slice(2)) {
  // A reader that hangs up (| head) mustn't crash us.
  process.stdout.on("error", () => {});
  const say = (line) => process.stdout.write(`${line}\n`);
  let opts;
  try {
    opts = parseCli(argv);
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    warn(`${e.message}\n\n${USAGE}`);
    say(JSON.stringify({ votes: null, reason: "usage", error: e.message }));
    return EXIT.USAGE;
  }
  if (opts.command === "help" || opts.command === "version") {
    say(opts.command === "help" ? USAGE : VERSION);
    return EXIT.ANSWERED;
  }
  try {
    const outcome = await vote(opts);
    say(outcomeJson(outcome));
    if (!outcome.answered) {
      const unsent = outcome.unsent ? `; ${outcome.unsent} vote${outcome.unsent === 1 ? " was" : "s were"} made but never sent, so they don't count` : "";
      warn(`no answer (${outcome.reason}); this is not a vote or a yes${unsent}`);
    }
    return outcome.answered ? EXIT.ANSWERED : EXIT.NO_ANSWER;
  } catch (e) {
    const message = e instanceof PortalError ? e.message : `${e.name}: ${e.message}`;
    warn(message);
    say(JSON.stringify({ votes: null, reason: "error", error: message }));
    return EXIT.ERROR;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = await main();
}
