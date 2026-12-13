import assert from "node:assert/strict";
import { lstatSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { after, describe, it } from "node:test";

import {
  EnvFile,
  KeyError,
  Secret,
  ValueError,
  assignment,
  checkValue,
  encode,
  isSopsDotenv,
  parseKeyName,
  parseKeySpec,
  plan,
  writePrivate,
} from "../scripts/envfile.mjs";

const dir = mkdtempSync(join(tmpdir(), "agent-secrets-envfile-"));
after(() => rmSync(dir, { recursive: true, force: true }));

describe("key names", () => {
  it("accepts env names", () => {
    for (const ok of ["A", "_X", "DISCORD_CLIENT_ID", "a1_b2"]) assert.equal(parseKeyName(ok), ok);
  });
  it("rejects anything else", () => {
    for (const bad of ["", "1A", "A-B", "A B", "A.B", "É"]) assert.throws(() => parseKeyName(bad), KeyError);
  });
  it("splits a hint off at the first colon", () => {
    assert.deepEqual(parseKeySpec("TOKEN:Portal → Keys: copy it"), { name: "TOKEN", hint: "Portal → Keys: copy it" });
    assert.deepEqual(parseKeySpec(" TOKEN "), { name: "TOKEN", hint: null });
    assert.deepEqual(parseKeySpec("TOKEN:  "), { name: "TOKEN", hint: null });
  });
});

describe("Secret", () => {
  const s = new Secret("hunter2-value");
  it("hides its value everywhere but expose()", () => {
    assert.equal(s.expose(), "hunter2-value");
    for (const shown of [String(s), `${s}`, JSON.stringify({ s }), inspect(s), inspect({ s }, { depth: 5 })]) {
      assert.ok(!shown.includes("hunter2"), shown);
    }
  });
  it("can't be changed", () => {
    assert.throws(() => {
      s.extra = 1;
    });
  });
});

describe("assignment", () => {
  it("reads KEY=value and export KEY=value", () => {
    assert.deepEqual(assignment("A=1"), { key: "A", value: "1" });
    assert.deepEqual(assignment("  export   B = two "), { key: "B", value: "two" });
    assert.deepEqual(assignment("C=a=b"), { key: "C", value: "a=b" });
  });
  it("ignores comments and non-assignments", () => {
    for (const l of ["# A=1", "", "just text", "1A=x", "A-B=x"]) assert.equal(assignment(l), null);
  });
});

describe("values", () => {
  it("refuses empty and multi-line values", () => {
    assert.throws(() => checkValue(""), (e) => e instanceof ValueError && e.code === "empty");
    for (const v of ["a\nb", "a\rb", "a\0b"]) assert.throws(() => checkValue(v), (e) => e.code === "multiline");
  });
  it("refuses ' mixed with double-quote specials only when quoting", () => {
    assert.throws(() => checkValue(`it's $x`), (e) => e.code === "unquotable");
    assert.doesNotThrow(() => checkValue(`it's $x`, { quoted: false }));
  });
  it("quotes only as much as needed", () => {
    assert.equal(encode("abc-1.2/x:y@z+w,~%="), "abc-1.2/x:y@z+w,~%=");
    assert.equal(encode("has space $HOME"), "'has space $HOME'");
    assert.equal(encode("it's"), `"it's"`);
  });
});

describe("EnvFile", () => {
  it("knows which keys have values", () => {
    const env = EnvFile.parse("A=1\nB=\nC=''\nD=\"\"\n# E=1\nexport F=x\nG=ENC[AES256_GCM,data:,iv:x,tag:y,type:str]\nH=ENC[AES256_GCM,data:abc,iv:x]\n");
    assert.deepEqual(
      ["A", "B", "C", "D", "E", "F", "G", "H"].filter((k) => env.has(k)),
      ["A", "F", "H"],
    );
  });
  it("sets in place, drops later duplicates and keeps everything else", () => {
    const env = EnvFile.parse("# top\nA=old\nB=keep\nA=dup\n\n# end");
    env.set("A", new Secret("new value"));
    env.set("C", new Secret("c"));
    assert.equal(env.render(), "# top\nA='new value'\nB=keep\n\n# end\nC=c\n");
  });
  it("writes raw values for sops", () => {
    const env = new EnvFile();
    env.set("A", new Secret(`it's "q" $x`), { raw: true });
    assert.equal(env.render(), `A=it's "q" $x\n`);
  });
  it("renders an empty file as nothing", () => {
    assert.equal(new EnvFile().render(), "");
    assert.equal(EnvFile.parse("A=1\r\nB=2\r\n").render(), "A=1\nB=2\n");
  });
});

describe("isSopsDotenv", () => {
  it("spots sops metadata keys", () => {
    assert.ok(isSopsDotenv("A=ENC[x]\nsops_version=3.13.3\n"));
    assert.ok(isSopsDotenv("sops_mac=ENC[x]"));
    assert.ok(!isSopsDotenv("A=1\n# sops_version=1\n"));
    assert.ok(!isSopsDotenv(null));
  });
});

describe("plan", () => {
  const env = EnvFile.parse("A=1\nB=\n");
  const specs = ["A", "B", "C", "B"].map(parseKeySpec);
  it("asks for missing keys once and reports present ones", () => {
    const p = plan(env, specs, false);
    assert.deepEqual(p.present, ["A"]);
    assert.deepEqual(p.ask.map((s) => s.name), ["B", "C"]);
  });
  it("asks for everything with overwrite", () => {
    assert.deepEqual(plan(env, specs, true).ask.map((s) => s.name), ["A", "B", "C"]);
  });
});

describe("writePrivate", () => {
  it("writes 0600 and replaces the file", () => {
    const path = join(dir, "w.env");
    writeFileSync(path, "OLD=1\n", { mode: 0o644 });
    writePrivate(path, "NEW=1\n");
    assert.equal(readFileSync(path, "utf8"), "NEW=1\n");
    assert.equal(statSync(path).mode & 0o777, 0o600);
  });
  it("never writes through a planted temp-file symlink", () => {
    const path = join(dir, "s.env");
    const victim = join(dir, "victim");
    writeFileSync(victim, "untouched");
    symlinkSync(victim, join(dir, ".s.env.agent-secrets.tmp"));
    writePrivate(path, "A=1\n");
    assert.equal(readFileSync(victim, "utf8"), "untouched");
    assert.ok(!lstatSync(path).isSymbolicLink());
  });
});
