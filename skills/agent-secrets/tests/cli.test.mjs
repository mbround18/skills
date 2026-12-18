// End to end: the CLI as an agent runs it, with a test standing in for the
// person at the browser. The sops cases need `sops` and `age-keygen` on
// PATH and are skipped without them.

import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, it } from "node:test";

import { chooseStore, parseCli, request } from "../scripts/agent-secrets.mjs";
import { Secret, parseKeySpec } from "../scripts/envfile.mjs";

const CLI = fileURLToPath(new URL("../scripts/agent-secrets.mjs", import.meta.url));
const root = mkdtempSync(join(tmpdir(), "agent-secrets-cli-"));
after(() => rmSync(root, { recursive: true, force: true }));

let n = 0;
function repo({ gitignore = null } = {}) {
  const dir = join(root, `r${n++}`);
  mkdirSync(dir);
  execFileSync("git", ["init", "-q", dir]);
  if (gitignore !== null) writeFileSync(join(dir, ".gitignore"), gitignore);
  return dir;
}

/** Runs the CLI; `answer` is posted to the page once it's announced. */
function run(args, { cwd, env = {}, answer = null } = {}) {
  return new Promise((resolve) => {
    // AGENT_SECRETS_NO_OPEN: never open a real browser from the tests.
    const child = spawn(process.execPath, [CLI, ...args], { cwd, env: { ...process.env, AGENT_SECRETS_NO_OPEN: "1", ...env } });
    let stdout = "";
    let stderr = "";
    let posted = false;
    child.stdout.on("data", async (chunk) => {
      stdout += chunk;
      const url = stdout.match(/^url: (\S+)$/m)?.[1];
      if (url && answer && !posted) {
        posted = true;
        // As a browser would: load the page, then post with its CSRF token.
        const html = await (await fetch(url)).text();
        const csrf = html.match(/name="agent-secrets-csrf" value="([0-9a-f]{32})"/)[1];
        await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded", origin: new URL(url).origin },
          body: new URLSearchParams({ ...answer, "agent-secrets-csrf": csrf }),
        });
      }
    });
    child.stderr.on("data", (c) => (stderr += c));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

const SECRET = "s3cr3t-value-xyz";

function assertNoValue(result, ...values) {
  for (const v of values) {
    assert.ok(!result.stdout.includes(v), "a value reached stdout");
    assert.ok(!result.stderr.includes(v), "a value reached stderr");
  }
}

describe("argument parsing", () => {
  it("rejects bad input as usage errors", async () => {
    for (const args of [["request"], ["request", "--key", "1BAD"], ["request", "--key", "A", "--store", "vault"], ["nope"], ["check", "--key", "A", "--lan"], ["check", "--key", "A", "--no-open"], ["request", "--key", "A", "--timeout", "99999999"], ["request", "--key", "A", "--timeout", "0"]]) {
      const r = await run(args, { cwd: root });
      assert.equal(r.code, 2, args.join(" "));
    }
  });
  it("parses keys, hints and numbers", () => {
    const o = parseCli(["request", "--key", "A:hint here", "--key", "B", "--timeout", "1.5", "--port", "0"]);
    assert.deepEqual(o.keys, [{ name: "A", hint: "hint here" }, { name: "B", hint: null }]);
    assert.equal(o.timeoutMs, 1500);
  });
});

describe("chooseStore", () => {
  const base = { target: "/x/.env", store: "auto", allowUnignored: false };
  it("writes plaintext to an ignored file and encrypts a tracked one", () => {
    assert.equal(chooseStore({ ...base, text: null, tracked: false }).store, "plain");
    assert.equal(chooseStore({ ...base, text: null, tracked: true }).store, "sops");
  });
  it("keeps an encrypted file encrypted, even when ignored", () => {
    assert.equal(chooseStore({ ...base, text: "A=ENC[x]\nsops_version=3\n", tracked: false }).store, "sops");
    assert.throws(() => chooseStore({ ...base, store: "plain", text: "sops_version=3\n", tracked: false }), /sops-encrypted/);
  });
  it("refuses to encrypt over plaintext values or write plaintext where git would commit it", () => {
    assert.throws(() => chooseStore({ ...base, text: "A=1\n", tracked: true }), /plaintext values/);
    assert.throws(() => chooseStore({ ...base, store: "plain", text: null, tracked: true }), /git would commit/);
    assert.equal(chooseStore({ ...base, store: "plain", allowUnignored: true, text: null, tracked: true }).store, "plain");
  });
});

describe("plaintext", () => {
  it("writes a git-ignored file, 0600, printing key names only", async () => {
    const dir = repo({ gitignore: ".env\n" });
    writeFileSync(join(dir, ".env"), "# keep me\nPRESENT=1\n");
    const r = await run(["request", "--key", "PRESENT", "--key", "NEW_KEY:where", "--title", "T"], {
      cwd: dir,
      answer: { NEW_KEY: SECRET },
    });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /^present: PRESENT$/m);
    assert.match(r.stdout, /^saved: NEW_KEY$/m);
    assertNoValue(r, SECRET);
    assert.equal(readFileSync(join(dir, ".env"), "utf8"), `# keep me\nPRESENT=1\nNEW_KEY=${SECRET}\n`);
    assert.equal(statSync(join(dir, ".env")).mode & 0o777, 0o600);
  });

  it("doesn't open a page when nothing is missing", async () => {
    const dir = repo({ gitignore: ".env\n" });
    writeFileSync(join(dir, ".env"), "A=1\n");
    const r = await run(["request", "--key", "A"], { cwd: dir });
    assert.equal(r.code, 0);
    assert.doesNotMatch(r.stdout, /url:/);
  });

  it("check reports present and missing keys", async () => {
    const dir = repo({ gitignore: ".env\n" });
    writeFileSync(join(dir, ".env"), "A=1\nB=\n");
    const r = await run(["check", "--key", "A", "--key", "B"], { cwd: dir });
    assert.equal(r.code, 4);
    assert.equal(r.stdout, "present: A\nmissing: B\n");
  });

  it("times out with exit 3 and writes nothing", async () => {
    const dir = repo({ gitignore: ".env\n" });
    const r = await run(["request", "--key", "A", "--timeout", "0.3"], { cwd: dir });
    assert.equal(r.code, 3);
    assert.throws(() => statSync(join(dir, ".env")));
  });

  it("refuses a file git would commit when there's no sops rule, before asking anyone", async () => {
    const dir = repo();
    const r = await run(["request", "--key", "A", "--timeout", "5"], { cwd: dir, env: { AGENT_SECRETS_SOPS: "sops-not-installed-here" } });
    assert.equal(r.code, 1);
    assert.doesNotMatch(r.stdout, /url:/);
    assert.match(r.stderr, /nothing was written/);
  });
});

const haveSops = spawnSync("sops", ["--version"]).status === 0 && spawnSync("age-keygen", ["--help"]).status !== null;

describe("sops", { skip: haveSops ? false : "needs sops and age-keygen on PATH" }, () => {
  function sopsRepo() {
    const dir = repo();
    const key = join(dir, "..", `key${n}.txt`);
    execFileSync("age-keygen", ["-o", key], { stdio: "ignore" });
    const pub = execFileSync("age-keygen", ["-y", key], { encoding: "utf8" }).trim();
    writeFileSync(join(dir, ".sops.yaml"), `creation_rules:\n  - path_regex: ^secrets/.*\\.env$\n    age: ${pub}\n`);
    mkdirSync(join(dir, "secrets"));
    return { dir, env: { SOPS_AGE_KEY_FILE: key } };
  }
  const decrypt = (path, env) =>
    execFileSync("sops", ["decrypt", "--input-type", "dotenv", "--output-type", "dotenv", path], {
      encoding: "utf8",
      env: { ...process.env, ...env },
    });

  it("encrypts a file git would commit, and adds to it later", async () => {
    const { dir, env } = sopsRepo();
    const file = join(dir, "secrets", "app.env");
    const first = await run(["request", "--env", "secrets/app.env", "--key", "A_TOKEN"], { cwd: dir, env, answer: { A_TOKEN: `it's "${SECRET}"` } });
    assert.equal(first.code, 0, first.stderr);
    assert.match(first.stdout, /^saved: A_TOKEN$/m);
    assertNoValue(first, SECRET);
    const cipher = readFileSync(file, "utf8");
    assert.ok(!cipher.includes(SECRET));
    assert.match(cipher, /^A_TOKEN=ENC\[/m);

    const second = await run(["request", "--env", "secrets/app.env", "--key", "A_TOKEN", "--key", "B_TOKEN"], { cwd: dir, env, answer: { B_TOKEN: "second-value" } });
    assert.equal(second.code, 0, second.stderr);
    assert.match(second.stdout, /^present: A_TOKEN$/m);
    assert.equal(decrypt(file, env), `A_TOKEN=it's "${SECRET}"\nB_TOKEN=second-value\n`);
  });

  it("checks an encrypted file without its key", async () => {
    const { dir, env } = sopsRepo();
    await run(["request", "--env", "secrets/a.env", "--key", "A"], { cwd: dir, env, answer: { A: "value-1" } });
    const r = await run(["check", "--env", "secrets/a.env", "--key", "A", "--key", "B"], { cwd: dir, env: { SOPS_AGE_KEY_FILE: "/nonexistent" } });
    assert.equal(r.code, 4);
    assert.equal(r.stdout, "present: A\nmissing: B\n");
  });

  it("finds the repo's .sops.yaml when run from another directory", async () => {
    const { dir, env } = sopsRepo();
    const file = join(dir, "secrets", "far.env");
    const r = await run(["request", "--env", file, "--key", "A"], { cwd: root, env, answer: { A: "from-elsewhere" } });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(decrypt(file, env), "A=from-elsewhere\n");
  });

  it("takes a relative SOPS_AGE_KEY_FILE", async () => {
    const { dir, env } = sopsRepo();
    await run(["request", "--env", "secrets/k.env", "--key", "A"], { cwd: dir, env, answer: { A: "v1" } });
    const rel = join("..", env.SOPS_AGE_KEY_FILE.split("/").at(-1));
    const r = await run(["request", "--env", "secrets/k.env", "--key", "B"], { cwd: dir, env: { SOPS_AGE_KEY_FILE: rel }, answer: { B: "v2" } });
    assert.equal(r.code, 0, r.stderr);
  });

  it("refuses sops_* key names", async () => {
    const { dir, env } = sopsRepo();
    const r = await run(["request", "--env", "secrets/r.env", "--key", "sops_mac"], { cwd: dir, env });
    assert.equal(r.code, 1);
    assert.doesNotMatch(r.stdout, /url:/);
  });

  it("won't encrypt over plaintext that appeared while waiting", async () => {
    const { dir, env } = sopsRepo();
    const file = join(dir, "secrets", "race.env");
    Object.assign(process.env, env);
    const prompt = async () => {
      writeFileSync(file, "SNEAKY=plain\n");
      return new Map([["A", new Secret("v")]]);
    };
    await assert.rejects(
      request({ env: file, keys: [parseKeySpec("A")], store: "auto", overwrite: false, allowUnignored: false }, { prompt }),
      /gained plaintext values/,
    );
    assert.equal(readFileSync(file, "utf8"), "SNEAKY=plain\n");
  });

  it("fails before asking when no rule covers the file", async () => {
    const { dir, env } = sopsRepo();
    const r = await run(["request", "--env", "elsewhere.env", "--key", "A", "--timeout", "5"], { cwd: dir, env });
    assert.equal(r.code, 1);
    assert.doesNotMatch(r.stdout, /url:/);
    assert.match(r.stderr, /no \.sops\.yaml creation rule covers/);
  });

  it("fails before asking when the existing file can't be decrypted", async () => {
    const { dir, env } = sopsRepo();
    await run(["request", "--env", "secrets/a.env", "--key", "A"], { cwd: dir, env, answer: { A: "value-1" } });
    const r = await run(["request", "--env", "secrets/a.env", "--key", "B", "--timeout", "5"], { cwd: dir, env: { SOPS_AGE_KEY_FILE: "/nonexistent" } });
    assert.equal(r.code, 1);
    assert.doesNotMatch(r.stdout, /url:/);
    assert.match(r.stderr, /couldn't decrypt/);
  });

  it("refuses to encrypt over a tracked plaintext file", async () => {
    const { dir, env } = sopsRepo();
    writeFileSync(join(dir, "secrets", "p.env"), "OLD=plain\n");
    const r = await run(["request", "--env", "secrets/p.env", "--key", "NEW"], { cwd: dir, env });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /plaintext values/);
    assert.equal(readFileSync(join(dir, "secrets", "p.env"), "utf8"), "OLD=plain\n");
  });
});
