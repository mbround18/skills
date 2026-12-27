import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { RESTART_LIMIT, Refused, check, display, editableByMe, runLimit, visible } from "../scripts/policy.mjs";

const tmp = mkdtempSync(join(tmpdir(), "agent-sudo-policy-"));
after(() => rmSync(tmp, { recursive: true, force: true }));
const asRoot = (...command) => check({ command, reason: "test", cwd: tmp });
const asMe = (...command) => check({ command, reason: "test", cwd: tmp, asMe: true });
const refuses = (fn, re) => assert.throws(fn, (e) => e instanceof Refused && re.test(e.message));

describe("root commands", () => {
  it("become sudo -k with the program's full path", () => {
    const { argv } = asRoot("ls", "-l", "/root");
    assert.match(argv[0], /\/sudo$/);
    assert.deepEqual(argv.slice(1, 3), ["-k", "--"]);
    assert.match(argv[3], /^\/.*\/ls$/);
    assert.deepEqual(argv.slice(4), ["-l", "/root"]);
  });

  for (const [name, command, re] of [
    ["shells", ["bash", "-c", "id"], /root shell/],
    ["interpreters", ["perl", "x.pl"], /can't show/],
    ["wrappers", ["env", "FOO=1", "id"], /wraps another/],
    ["sudo itself", ["sudo", "id"], /leave out sudo/],
    ["find -exec", ["find", "/", "-exec", "rm", "{}", ";"], /shell syntax|second command/],
    ["pipes", ["ls", "|", "wc"], /shell syntax/],
    ["chains", ["ls", "&&", "id"], /shell syntax/],
    ["redirects", ["ls", ">", "/etc/x"], /shell syntax/],
    ["one quoted string", ["ls -l /root"], /separately/],
    ["unknown programs", ["no-such-program"], /wasn't found/],
    ["an empty command", [], /no command/],
    ["overlong commands", ["ls", "x".repeat(600)], /too long/],
    ["newlines", ["ls", "a\nb"], /hidden/],
    ["escape codes", ["ls", "\x1b[2J"], /hidden/],
    ["bidi overrides", ["ls", "a\u202eb"], /hidden/],
    ["zero-width characters", ["ls", "a\u200bb"], /hidden/],
    ["no-break spaces", ["ls", "a\u00a0b"], /hidden/],
  ]) {
    it(`refuse ${name}`, () => refuses(() => asRoot(...command), re));
  }

  it("refuse a program this account can edit", () => {
    const script = join(tmp, "tool");
    writeFileSync(script, "#!/bin/true\n");
    chmodSync(script, 0o755);
    refuses(() => asRoot(script), /changed by your own account/);
    refuses(() => asRoot("./tool"), /changed by your own account/);
  });

  it("refuse a shell behind a symlink", () => {
    const link = join(tmp, "innocent");
    symlinkSync("/bin/sh", link);
    refuses(() => asRoot(link), /root shell/);
  });

  it("don't look on the caller's PATH", () => {
    writeFileSync(join(tmp, "only-mine"), "#!/bin/true\n", { mode: 0o755 });
    refuses(() => check({ command: ["only-mine"], reason: "r", cwd: tmp, path: tmp }), /wasn't found/);
  });

  it("point out argument files this account can edit", () => {
    writeFileSync(join(tmp, "app.conf"), "x");
    assert.match(asRoot("cp", "app.conf", "/etc/app.conf").notes.join(), /app\.conf, which your own account can edit/);
    assert.deepEqual(asRoot("ls", "/etc/passwd").notes, []);
  });
});

describe("--as-me", () => {
  it("runs the program directly, without sudo", () => {
    const { argv } = asMe("ls", "-l");
    assert.match(argv[0], /\/ls$/);
    assert.deepEqual(argv.slice(1), ["-l"]);
  });
  it("still refuses inline code, wrappers and sudo", () => {
    refuses(() => asMe("bash", "-c", "id"), /inline/);
    refuses(() => asMe("bash", "-lc", "id"), /inline/);
    refuses(() => asMe("bash"), /interactive/);
    refuses(() => asMe("perl", "-e", "1"), /inline/);
    refuses(() => asMe("env", "id"), /wraps/);
    refuses(() => asMe("sudo", "id"), /leave out/);
  });
  it("refuses shell syntax in an ssh command", () => {
    writeFileSync(join(tmp, "ssh"), "#!/bin/true\n", { mode: 0o755 });
    const ssh = (...args) => check({ command: ["ssh", ...args], reason: "r", cwd: tmp, asMe: true, path: tmp });
    refuses(() => ssh("-t", "host", "sudo id; id"), /remote command/);
    assert.deepEqual(ssh("-t", "host", "sudo", "id").argv.slice(1), ["-t", "host", "sudo", "id"]);
  });
});

describe("text", () => {
  it("needs a one-line reason", () => {
    refuses(() => check({ command: ["ls"], reason: " ", cwd: tmp }), /--reason/);
    refuses(() => check({ command: ["ls"], reason: "a\nCommand: ls", cwd: tmp }), /one line/);
  });
  it("makes hidden characters visible", () => assert.equal(visible("a\x1b[2J\u202eb c"), "a<U+001B>[2J<U+202E>b c"));
  it("quotes arguments that a shell would split", () => assert.equal(display(["cp", "my file", "it's"]), `cp 'my file' 'it'\\''s'`));
  it("knows what this account can edit", () => {
    assert.equal(editableByMe(tmp), true);
    assert.equal(editableByMe(join(tmp, "missing")), true);
    assert.equal(editableByMe("/etc/passwd"), false);
  });
});

describe("the run limit", () => {
  for (const c of ["systemctl reboot", "/usr/sbin/shutdown -r now", "ssh web1 sudo reboot", "uv run ansible web1 -K -b -m ansible.builtin.reboot"]) {
    it(`is on for "${c}"`, () => assert.equal(runLimit(c.split(" ")), RESTART_LIMIT));
  }
  for (const c of ["make upgrade TARGET=web1", "ls /run/reboot-required", "systemctl restart nginx"]) {
    it(`is off for "${c}"`, () => assert.equal(runLimit(c.split(" ")), undefined));
  }
  it("is what was asked for, when given", () => {
    assert.equal(runLimit(["reboot"], 900), 900);
    assert.equal(runLimit(["ls"], 5), 5);
  });
});
