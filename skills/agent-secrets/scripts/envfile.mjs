// The .env side of agent-secrets: key names, the Secret wrapper, a .env
// file kept as lines (so comments and unrelated keys survive a write), and
// the private atomic write. Nothing here prints, logs or throws a value.

import { closeSync, fsyncSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { basename, dirname, join } from "node:path";

const KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HIDDEN = "Secret(<hidden>)";

export class KeyError extends Error {
  name = "KeyError";
}

export class ValueError extends Error {
  name = "ValueError";
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/** An env variable name: letters, digits and `_`, not starting with a digit. */
export function parseKeyName(name) {
  if (typeof name !== "string" || !KEY_RE.test(name)) {
    throw new KeyError(`\`${name}\` isn't a key name: use letters, digits and \`_\`, not starting with a digit`);
  }
  return name;
}

/** `NAME` or `NAME:where to find it` → { name, hint }. */
export function parseKeySpec(spec) {
  const i = spec.indexOf(":");
  const name = (i === -1 ? spec : spec.slice(0, i)).trim();
  const hint = i === -1 ? "" : spec.slice(i + 1).trim();
  return { name: parseKeyName(name), hint: hint || null };
}

/**
 * A value a person typed in. Every way of turning it into text except
 * expose() shows a placeholder, so it can't leak through a log line, an
 * error message, JSON or a test failure.
 */
export class Secret {
  #value;
  constructor(value) {
    this.#value = String(value);
    Object.freeze(this);
  }
  expose() {
    return this.#value;
  }
  toString() {
    return HIDDEN;
  }
  toJSON() {
    return HIDDEN;
  }
  [Symbol.toPrimitive]() {
    return HIDDEN;
  }
  [Symbol.for("nodejs.util.inspect.custom")]() {
    return HIDDEN;
  }
}

/** The key and raw value a line assigns, if it assigns one: `KEY=…` or `export KEY=…`. */
export function assignment(line) {
  let rest = line.trimStart();
  if (rest.startsWith("#")) return null;
  if (rest.startsWith("export ")) rest = rest.slice(7).trimStart();
  const eq = rest.indexOf("=");
  if (eq === -1) return null;
  const key = rest.slice(0, eq).trimEnd();
  if (!KEY_RE.test(key)) return null;
  return { key, value: rest.slice(eq + 1).trim() };
}

// sops encrypts "" as ENC[...,data:,...]: still no value.
const EMPTY_SOPS = /^ENC\[[A-Z0-9_]+,data:,/;

function isEmptyValue(value) {
  return value === "" || value === '""' || value === "''" || EMPTY_SOPS.test(value);
}

const BARE = /^[A-Za-z0-9_\-./:@+,~%=]+$/;
const DOUBLE_QUOTE_SPECIAL = /["\\$`]/;

/**
 * Whether `value` can be written to a .env file as one line. `quoted`
 * is false for sops files, which store the value as written, so the
 * quoting conflict doesn't apply there.
 */
export function checkValue(value, { quoted = true } = {}) {
  if (value.length === 0) throw new ValueError("empty", "the value is empty");
  if (/[\n\r\0]/.test(value)) {
    throw new ValueError("multiline", "the value has a line break or NUL; .env values are one line");
  }
  if (quoted && value.includes("'") && DOUBLE_QUOTE_SPECIAL.test(value)) {
    throw new ValueError("unquotable", "the value has both ' and one of \" \\ $ `, which .env readers disagree about");
  }
}

/** Bare when safe, else single quotes (literal everywhere), else double quotes. */
export function encode(value) {
  checkValue(value);
  if (BARE.test(value)) return value;
  if (!value.includes("'")) return `'${value}'`;
  return `"${value}"`;
}

/** A .env file as lines, so everything not being set is written back as it was. */
export class EnvFile {
  constructor(lines = []) {
    this.lines = lines;
  }

  static parse(text) {
    const lines = text.split(/\r?\n/);
    if (lines.at(-1) === "") lines.pop();
    return new EnvFile(lines);
  }

  /** Reads `path`, or an empty file when it doesn't exist yet. */
  static load(path) {
    const text = readText(path);
    return text === null ? new EnvFile() : EnvFile.parse(text);
  }

  /** Whether `key` is assigned a non-empty value. */
  has(key) {
    return this.lines.some((line) => {
      const a = assignment(line);
      return a !== null && a.key === key && !isEmptyValue(a.value);
    });
  }

  /** Whether any line assigns anything. */
  hasAssignments() {
    return this.lines.some((line) => assignment(line) !== null);
  }

  /**
   * Sets `key` where it was first assigned, dropping later assignments, or
   * appends it. `raw` writes the value as-is, for sops, which stores
   * dotenv values verbatim and would keep quotes as part of the value.
   */
  set(key, secret, { raw = false } = {}) {
    const value = secret.expose();
    if (raw) checkValue(value, { quoted: false });
    const line = `${key}=${raw ? value : encode(value)}`;
    let placed = false;
    this.lines = this.lines.flatMap((l) => {
      const a = assignment(l);
      if (a === null || a.key !== key) return [l];
      if (placed) return [];
      placed = true;
      return [line];
    });
    if (!placed) this.lines.push(line);
  }

  render() {
    return this.lines.length === 0 ? "" : `${this.lines.join("\n")}\n`;
  }
}

/** A sops-encrypted dotenv file carries its metadata as sops_* keys. */
export function isSopsDotenv(text) {
  if (!text) return false;
  return text.split(/\r?\n/).some((line) => {
    const a = assignment(line);
    return a !== null && (a.key === "sops_version" || a.key === "sops_mac");
  });
}

/** File contents, or null when there's no file. */
export function readText(path) {
  try {
    return readFileSync(path, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
}

/**
 * What a request still has to ask for. Keys that already have a value are
 * skipped unless `overwrite`; a key named twice is asked once.
 */
export function plan(env, specs, overwrite) {
  const ask = [];
  const present = [];
  for (const spec of specs) {
    if (ask.some((s) => s.name === spec.name) || present.includes(spec.name)) continue;
    if (!overwrite && env.has(spec.name)) present.push(spec.name);
    else ask.push(spec);
  }
  return { ask, present };
}

/**
 * Replaces `path` with `contents` through a new temporary file in the same
 * directory, readable by its owner only (0600).
 */
export function writePrivate(path, contents) {
  const tmp = join(dirname(path), `.${basename(path)}.agent-secrets.tmp`);
  // A leftover from a killed run: removed, never followed, so the
  // exclusive create below can't write through a planted symlink.
  try {
    unlinkSync(tmp);
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
  const fd = openSync(tmp, "wx", 0o600);
  try {
    try {
      writeSync(fd, contents);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {}
    throw e;
  }
}
