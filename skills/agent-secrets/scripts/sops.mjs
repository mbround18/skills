// The sops side of agent-secrets: decrypt and encrypt dotenv text through
// the sops CLI, with plaintext passing only through pipes (stdin/stdout),
// never a file or an argument. sops reads .sops.yaml for recipients and its
// usual key sources (SOPS_AGE_KEY_FILE, ~/.config/sops/age/keys.txt, KMS…).

import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";

import { EnvFile, assignment } from "./envfile.mjs";

const DOTENV = ["--input-type", "dotenv", "--output-type", "dotenv"];
// Probes run before anyone types a value, so a missing rule or key fails fast.
const PROBE = "AGENT_SECRETS_PROBE=probe\n";

export class SopsError extends Error {
  name = "SopsError";
}

function bin() {
  return process.env.AGENT_SECRETS_SOPS || "sops";
}

/**
 * Removes every value the plaintext holds from `text`, so an error that
 * quotes a dotenv line can't carry a secret out. Very short values are
 * left: redacting "1" would garble the message and hides nothing.
 */
export function redact(text, plaintext) {
  let out = text;
  for (const line of (plaintext ?? "").split(/\r?\n/)) {
    const a = assignment(line);
    if (a && a.value.length >= 3) out = out.split(a.value).join("<hidden>");
  }
  return out;
}

function firstLine(text) {
  return (
    (text ?? "")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean) ?? ""
  );
}

/** The environment for sops, with a relative age key file made absolute (sops runs elsewhere). */
function sopsEnv() {
  const env = { ...process.env };
  if (env.SOPS_AGE_KEY_FILE) env.SOPS_AGE_KEY_FILE = resolve(env.SOPS_AGE_KEY_FILE);
  return env;
}

// sops looks for .sops.yaml from its working directory upwards, so it runs
// from the file's directory: the repo's rules apply wherever the agent is.
function run(args, input, cwd) {
  // sops reads stdin by opening /dev/stdin, which fails on the socket Node
  // hands a child as stdin. `cat |` gives it a real pipe; the plaintext
  // still only ever passes through memory.
  const [cmd, argv] = input === undefined ? [bin(), args] : ["/bin/sh", ["-c", 'cat | "$@"', "sh", bin(), ...args]];
  const result = spawnSync(cmd, argv, {
    input,
    cwd,
    env: sopsEnv(),
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["pipe", "pipe", "pipe"],
  });
  if (result.error) {
    if (result.error.code === "ENOENT") {
      throw new SopsError("sops isn't installed or isn't on PATH (https://github.com/getsops/sops)");
    }
    throw new SopsError(`running sops: ${result.error.message}`);
  }
  return result;
}

/** Whether a sops binary runs at all. */
export function sopsAvailable() {
  try {
    return run(["--version"]).status === 0;
  } catch {
    return false;
  }
}

/** The plaintext of the sops-encrypted dotenv file at `path`. */
export function decrypt(path) {
  const result = run(["decrypt", ...DOTENV, path], undefined, dirname(path));
  if (result.status !== 0) {
    const why = firstLine(result.stderr);
    throw new SopsError(
      `sops couldn't decrypt ${path}${why ? `: ${why}` : ""}. Adding to an encrypted file needs its private key (SOPS_AGE_KEY_FILE or ~/.config/sops/age/keys.txt for age)`,
    );
  }
  return result.stdout;
}

/**
 * `plaintext` encrypted for `path`'s creation rule in .sops.yaml. The path
 * only selects the rule (and is never written here); the result is the
 * file's new contents.
 */
export function encrypt(path, plaintext) {
  const result = run(["encrypt", ...DOTENV, "--filename-override", path, "/dev/stdin"], plaintext, dirname(path));
  if (result.status !== 0) {
    const why = redact(firstLine(result.stderr), plaintext);
    if (/no matching creation rules/i.test(why) || /config file not found/i.test(why)) {
      throw new SopsError(
        `no .sops.yaml creation rule covers ${path}: add a rule whose path_regex matches it, or git-ignore the file to keep it in plaintext`,
      );
    }
    throw new SopsError(`sops couldn't encrypt for ${path}${why ? `: ${why}` : ""}`);
  }
  return result.stdout;
}

/**
 * Fails, before anyone is asked for anything, when the request couldn't
 * be written: no sops, no rule for a new file, or no key to an existing one.
 */
export function preflight(path, existingEncrypted) {
  if (existingEncrypted) decrypt(path);
  else encrypt(path, PROBE);
}

/** The decrypted EnvFile for an existing sops file, or an empty one for a new file. */
export function loadEncrypted(path, existingEncrypted) {
  return existingEncrypted ? EnvFile.parse(decrypt(path)) : new EnvFile();
}
