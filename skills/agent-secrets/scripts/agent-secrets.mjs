#!/usr/bin/env node
// agent-secrets: an agent names the keys an env file needs; a person types
// the values into a one-time page; this script writes them — in plaintext
// to a git-ignored file, or sops-encrypted to one git would commit. The
// agent only ever sees key names and whether the write worked: no value is
// printed, logged or put in an error, on any path.
//
// Exit codes: 0 ok, 1 error, 2 usage, 3 nobody answered in time,
// 4 (`check`) keys are missing.

import { spawn, spawnSync } from "node:child_process";
import { createSocket } from "node:dgram";
import { existsSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { EnvFile, KeyError, isSopsDotenv, parseKeySpec, plan, readText, writePrivate } from "./envfile.mjs";
import { PromptError, serve } from "./portal.mjs";
import * as sops from "./sops.mjs";

export const EXIT = { OK: 0, ERROR: 1, USAGE: 2, TIMED_OUT: 3, MISSING: 4 };
export const VERSION = "1.0.0";

const MAX_TIMEOUT_S = 7 * 24 * 3600;

const USAGE = `agent-secrets ${VERSION}
Ask a person for the .env values an agent needs. Values go from the browser
to the file; stdout only ever names keys.

Usage:
  agent-secrets request --key NAME[:HINT] [--key …] [options]
  agent-secrets check   --key NAME [--key …] [--env FILE]

request options:
  --env FILE         env file to fill (default .env); created 0600 if missing
  --key NAME[:HINT]  a key to ask for; the hint shows under its field
  --store MODE       auto (default), plain or sops. auto encrypts with sops
                     when the file is already sops-encrypted or git would
                     commit it, and writes plaintext when git ignores it
  --overwrite        ask again for keys that already have a value
  --lan              listen on every interface so a phone on the same
                     network can open the page (plain HTTP; trusted networks only)
  --port N           port to listen on (default: a free one)
  --timeout SECONDS  how long to wait for an answer (default 900)
  --no-open          don't open the page in the browser; just print the URL
  --title TEXT       heading on the page
  --note TEXT        a sentence on the page, e.g. where to find the values
  --allow-unignored  with --store plain: write plaintext even though git
                     would commit the file

stdout: "present: KEY", "url: …", "saved: KEY", "missing: KEY" (check).
Exit: 0 ok, 1 error, 2 usage, 3 nobody answered in time, 4 keys missing (check).`;

class UsageError extends Error {}
class Failure extends Error {}

function say(line) {
  process.stdout.write(`${line}\n`);
}

function warn(line) {
  process.stderr.write(`agent-secrets: ${line}\n`);
}

export function parseCli(argv) {
  const [command, ...rest] = argv;
  if (!command || command === "help" || command === "--help" || command === "-h") return { command: "help" };
  if (command === "--version" || command === "-V") return { command: "version" };
  if (command !== "request" && command !== "check") throw new UsageError(`unknown command \`${command}\``);

  let parsed;
  try {
    parsed = parseArgs({
      args: rest,
      strict: true,
      allowPositionals: false,
      options: {
        env: { type: "string", default: ".env" },
        key: { type: "string", multiple: true, default: [] },
        store: { type: "string", default: "auto" },
        overwrite: { type: "boolean", default: false },
        lan: { type: "boolean", default: false },
        port: { type: "string", default: "0" },
        timeout: { type: "string", default: "900" },
        title: { type: "string" },
        note: { type: "string" },
        "allow-unignored": { type: "boolean", default: false },
        "no-open": { type: "boolean", default: false },
      },
    }).values;
  } catch (e) {
    throw new UsageError(e.message);
  }
  if (parsed.key.length === 0) throw new UsageError("give at least one --key");
  let keys;
  try {
    keys = parsed.key.map(parseKeySpec);
  } catch (e) {
    if (e instanceof KeyError) throw new UsageError(e.message);
    throw e;
  }
  if (!["auto", "plain", "sops"].includes(parsed.store)) throw new UsageError("--store is auto, plain or sops");
  const port = Number(parsed.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new UsageError("--port is 0–65535");
  const timeout = Number(parsed.timeout);
  // setTimeout fires at once past 2^31-1 ms, so cap well inside it.
  if (!(timeout > 0 && timeout <= MAX_TIMEOUT_S)) throw new UsageError(`--timeout is seconds, above 0 and at most ${MAX_TIMEOUT_S}`);
  if (command === "check" && rest.some((a) => /^--(store|overwrite|lan|port|timeout|title|note|allow-unignored|no-open)\b/.test(a))) {
    throw new UsageError("check takes only --env and --key");
  }
  return {
    command,
    env: parsed.env,
    keys,
    store: parsed.store,
    overwrite: parsed.overwrite,
    lan: parsed.lan,
    port,
    timeoutMs: Math.round(timeout * 1000),
    title: parsed.title ?? null,
    note: parsed.note ?? null,
    allowUnignored: parsed["allow-unignored"],
    open: !parsed["no-open"] && !process.env.AGENT_SECRETS_NO_OPEN,
  };
}

/** The env file's absolute path. Its directory must exist; the file needn't. */
export function absolute(env) {
  const name = basename(env);
  if (!name || name === "." || name === "..") throw new Failure(`${env} isn't a file path`);
  const dir = dirname(env) || ".";
  if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new Failure(`${dir}: no such directory`);
  return join(realpathSync(dir), name);
}

/**
 * True when the file sits in a git work tree and isn't ignored: committing
 * would publish it. Outside a repository, or without git, nothing would.
 */
export function trackedByGit(path) {
  const result = spawnSync("git", ["-C", dirname(path), "check-ignore", "-q", "--", basename(path)], {
    stdio: "ignore",
  });
  return result.status === 1;
}

/**
 * Decides how `target` is written: "plain" or "sops". Refuses the
 * combinations that would put a plaintext value where git would commit it,
 * or mix plaintext into an encrypted file.
 */
export function chooseStore({ target, store, allowUnignored, text = readText(target), tracked = trackedByGit(target) }) {
  const encrypted = isSopsDotenv(text);
  const plaintextValues = !encrypted && text !== null && EnvFile.parse(text).hasAssignments();

  if (store === "plain") {
    if (encrypted) throw new Failure(`${target} is sops-encrypted; use --store sops (or auto) to add to it`);
    if (tracked && !allowUnignored) {
      throw new Failure(`git would commit ${target}; git-ignore it, use --store sops to encrypt, or pass --allow-unignored`);
    }
    return { store: "plain", encrypted };
  }
  if (store === "sops" || encrypted || (tracked && !allowUnignored)) {
    if (plaintextValues) {
      throw new Failure(
        tracked && store !== "sops"
          ? `git would commit ${target} and it already holds plaintext values; git-ignore it, or encrypt it first (sops encrypt -i --input-type dotenv --output-type dotenv ${target})`
          : `${target} holds plaintext values; encrypt it first (sops encrypt -i --input-type dotenv --output-type dotenv ${target}) or use --store plain`,
      );
    }
    return { store: "sops", encrypted };
  }
  return { store: "plain", encrypted };
}

/** Opens the URL in the default browser. The URL goes as argv, never through a shell. */
export function openBrowser(url, platform = process.platform, env = process.env) {
  let cmd;
  let args;
  if (platform === "darwin") [cmd, args] = ["open", [url]];
  else if (platform === "win32") [cmd, args] = ["rundll32", ["url.dll,FileProtocolHandler", url]];
  else if (env.DISPLAY || env.WAYLAND_DISPLAY) [cmd, args] = ["xdg-open", [url]];
  else return false;
  try {
    const child = spawn(cmd, args, { stdio: "ignore", detached: true });
    child.on("error", () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

/** The address other machines reach this one on. Connecting UDP sends nothing. */
export function lanIp() {
  return new Promise((resolveIp) => {
    const socket = createSocket("udp4");
    socket.on("error", () => {
      socket.close();
      resolveIp(null);
    });
    socket.connect(9, "192.0.2.1", () => {
      const { address } = socket.address();
      socket.close();
      resolveIp(address);
    });
  });
}

function check({ env, keys }) {
  const path = resolve(env);
  const file = EnvFile.load(path);
  const { ask, present } = plan(file, keys, false);
  for (const name of present) say(`present: ${name}`);
  for (const spec of ask) say(`missing: ${spec.name}`);
  return ask.length === 0 ? EXIT.OK : EXIT.MISSING;
}

/**
 * Asks for the keys `opts.env` still needs and writes them. The file is
 * untouched unless every asked key comes back and the write succeeds.
 * `prompt(keys, text)` is the web form by default; tests pass their own.
 */
export async function request(opts, { prompt } = {}) {
  const target = absolute(opts.env);
  const { store, encrypted } = chooseStore({ target, store: opts.store, allowUnignored: opts.allowUnignored });
  const useSops = store === "sops";

  const { ask, present } = plan(EnvFile.load(target), opts.keys, opts.overwrite);
  if (ask.length === 0) return { present, saved: [] };

  if (useSops) {
    const reserved = ask.find((s) => s.name.startsWith("sops_"));
    if (reserved) throw new Failure(`${reserved.name}: sops_* names are sops's own metadata`);
    sops.preflight(target, encrypted);
    warn(`git would commit ${basename(target)} (or it is already encrypted): writing it with sops`);
  }

  const text = { title: opts.title, note: opts.note, target, sops: useSops };
  const values = await (prompt ?? webPrompt(opts))(ask, text);

  // Read again: the file may have changed while the person was typing.
  const after = readText(target);
  if (isSopsDotenv(after) !== encrypted) throw new Failure(`${target} changed between sops and plaintext while waiting`);
  if (useSops && !encrypted && after !== null && EnvFile.parse(after).hasAssignments()) {
    throw new Failure(`${target} gained plaintext values while waiting`);
  }
  const env = useSops ? sops.loadEncrypted(target, encrypted) : after === null ? new EnvFile() : EnvFile.parse(after);
  const saved = [];
  for (const spec of ask) {
    const value = values.get(spec.name);
    if (!value) throw new Failure(`the form didn't return ${spec.name}`);
    try {
      env.set(spec.name, value, { raw: useSops });
    } catch (e) {
      throw new Failure(`${spec.name}: ${e.message}`);
    }
    saved.push(spec.name);
  }
  writePrivate(target, useSops ? sops.encrypt(target, env.render()) : env.render());
  return { present, saved };
}

function webPrompt(opts) {
  return async (keys, text) => {
    let host = "127.0.0.1";
    let urlHost = "127.0.0.1";
    if (opts.lan) {
      const ip = await lanIp();
      if (!ip) throw new Failure("couldn't find this machine's LAN address");
      warn("--lan serves plain HTTP to the whole network; use it only on one you trust");
      host = "0.0.0.0";
      urlHost = ip;
    }
    const portal = serve({
      host,
      port: opts.port,
      urlHost,
      keys,
      text,
      timeoutMs: opts.timeoutMs,
      announce: (url) => {
        say(`url: ${url}`);
        if (opts.open && openBrowser(url)) warn("opened the page in your browser");
      },
    });
    const stop = () => portal.close();
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    try {
      return await portal.result;
    } finally {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
    }
  };
}

export async function main(argv = process.argv.slice(2)) {
  // A reader that hangs up (| head) mustn't crash the write.
  process.stdout.on("error", () => {});
  let opts;
  try {
    opts = parseCli(argv);
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    warn(`${e.message}\n\n${USAGE}`);
    return EXIT.USAGE;
  }
  if (opts.command === "help") {
    say(USAGE);
    return EXIT.OK;
  }
  if (opts.command === "version") {
    say(VERSION);
    return EXIT.OK;
  }
  try {
    if (opts.command === "check") return check(opts);
    const { present, saved } = await request(opts);
    for (const name of present) say(`present: ${name}`);
    for (const name of saved) say(`saved: ${name}`);
    return EXIT.OK;
  } catch (e) {
    if (e instanceof PromptError && e.timedOut) {
      warn("nobody answered before the time ran out; nothing was written");
      return EXIT.TIMED_OUT;
    }
    // Every error names keys and paths only, never a value.
    if (e instanceof Failure || e instanceof PromptError || e instanceof sops.SopsError) {
      warn(`${e.message}; nothing was written`);
      return EXIT.ERROR;
    }
    warn(`${e.code ?? e.name}: ${e.syscall ?? ""} ${e.path ?? ""}`.trim() + "; nothing was written");
    return EXIT.ERROR;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = await main();
}
