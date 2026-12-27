// End to end, with `script` (util-linux) standing in for the terminal window
// and the test typing for the person.

import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { ask, exitCode, makePlan, parseCli } from "../scripts/agent-sudo.mjs";
import { check } from "../scripts/policy.mjs";
import { plan } from "../scripts/terminal.mjs";
import { MAX_PLAN, claim, render } from "../scripts/window.mjs";

const CLI = fileURLToPath(new URL("../scripts/agent-sudo.mjs", import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), "agent-sudo-window-"));
after(() => rmSync(tmp, { recursive: true, force: true }));

/** A stand-in terminal: sends `keys` once the question shows, then `then(child)`. */
function person(keys, seen = {}, then = () => {}) {
  return (cmd) => {
    const child = spawn("script", ["-qefc", cmd.map((c) => `'${c}'`).join(" "), "/dev/null"], { stdio: ["pipe", "pipe", "inherit"] });
    seen.text = "";
    seen.closed = new Promise((r) => child.on("close", r));
    let asked = false;
    let ending = false;
    child.stdout.setEncoding("utf8").on("data", (c) => {
      seen.text += c;
      if (!asked && seen.text.includes("[y/N] ")) {
        asked = true;
        if (keys !== null) child.stdin.write(keys);
        then(child);
      }
      if (!ending && seen.text.includes("Press Enter")) {
        ending = true;
        child.stdin.write("\r");
      }
    });
    return "script";
  };
}

const request = (argv, extra = {}) => ({ argv, notes: [], reason: "a test", cwd: tmp, asMe: true, shareOutput: false, ...extra });
const go = (req, open, timeoutMs = 20_000) => ask(req, { timeoutMs, open });

describe("the window", () => {
  it("runs the command after yes and returns only the exit code", async () => {
    const seen = {};
    const file = join(tmp, "made");
    assert.deepEqual(await go(request(["/usr/bin/touch", file]), person("yes\r", seen)), { status: "ran", exitCode: 0, signal: null });
    assert.ok(existsSync(file));
    assert.ok(seen.text.includes(`/usr/bin/touch ${file}`), "shows the full command");
    await seen.closed;
  });

  for (const keys of ["y", "Y", " yes "]) {
    it(`takes "${keys}" as a yes`, async () => {
      assert.equal((await go(request(["/bin/true"]), person(`${keys}\r`))).status, "ran");
    });
  }

  it("reports a failing command", async () => {
    const r = await go(request(["/bin/false"]), person("yes\r"));
    assert.equal(r.exitCode, 1);
    assert.equal(exitCode(r), 4);
  });

  it("returns the output only when asked to", async () => {
    const r = await go(request(["/bin/echo", "hello there"], { shareOutput: true }), person("yes\r"));
    assert.equal(r.output.trim(), "hello there");
  });

  for (const [name, keys] of [["n", "n\r"], ["just Enter", "\r"], ["anything else", "yep\r"], ["Ctrl-C", "\x03"], ["Ctrl-D", "\x04"]]) {
    it(`runs nothing on ${name}`, async () => {
      const file = join(tmp, `no-${name}`);
      const r = await go(request(["/usr/bin/touch", file]), person(keys));
      assert.deepEqual(r, { status: "declined" });
      assert.equal(exitCode(r), 3);
      assert.ok(!existsSync(file));
    });
  }

  it("runs nothing when the window is closed", async () => {
    assert.deepEqual(await go(request(["/bin/true"]), person(null, {}, (c) => c.kill("SIGKILL"))), { status: "declined" });
  });

  it("says the outcome is unknown when the window closes mid-command", async () => {
    const r = await go(request(["/bin/sleep", "5"]), person("yes\r", {}, (c) => setTimeout(() => c.kill("SIGKILL"), 1000)));
    assert.equal(r.status, "interrupted");
    assert.equal(exitCode(r), 5);
  });

  it("gives up on a command that outlasts its limit, stops it and tells the agent", async () => {
    const seen = {};
    const time = `987.${process.pid}`; // ours alone, so pgrep can't find another run's
    const r = await go(request(["/bin/sleep", time], { runLimit: 1 }), person("yes\r", seen));
    assert.equal(r.status, "interrupted");
    assert.match(r.error, /gave up after 1 seconds/);
    assert.equal(exitCode(r), 5);
    await seen.closed;
    assert.match(seen.text, /Time limit: +gives up 1 seconds/);
    assert.match(seen.text, /closes itself/);
    assert.equal(spawnSync("pgrep", ["-f", `^/bin/sleep ${time}`]).status, 1, "nothing is left running");
  });

  it("leaves a command that finishes within its limit alone", async () => {
    assert.deepEqual(await go(request(["/bin/true"], { runLimit: 30 }), person("yes\r")), { status: "ran", exitCode: 0, signal: null });
  });

  it("can't be approved after the agent stops waiting", async () => {
    const seen = {};
    const file = join(tmp, "late");
    const late = person(null, seen, (c) => setTimeout(() => c.stdin.writable && c.stdin.write("yes\r"), 2500));
    assert.deepEqual(await go(request(["/usr/bin/touch", file]), late, 1500), { status: "timeout" });
    await seen.closed;
    assert.ok(!existsSync(file));
    assert.match(seen.text, /stopped waiting/);
  });

  it("reports a window that never opens, and no desktop at all", async () => {
    const r = await ask(request(["/bin/true"]), { timeoutMs: 5000, startMs: 300, open: () => "x" });
    assert.match(r.error, /didn't open/);
    assert.match((await go(request(["/bin/true"]), () => undefined)).error, /no desktop/);
  });

  it("only one side can claim a request", () => {
    const dir = mkdtempSync(join(tmp, "claim-"));
    assert.equal(claim(dir, "window"), true);
    assert.equal(claim(dir, "agent"), false);
  });

  const sudoFree = spawnSync("sudo", ["-kn", "true"]).status === 0;
  it("runs as root through sudo", { skip: sudoFree ? false : "sudo needs a password here" }, async () => {
    const { argv, notes } = check({ command: ["id", "-u"], reason: "r", cwd: "/" });
    const r = await go(request(argv, { notes, asMe: false, shareOutput: true }), person("yes\r"));
    assert.equal(r.output.trim(), "0");
  });
});

describe("what it shows", () => {
  const who = { host: "box", user: "me" };
  it("says root or not, whether output is shared, and puts the command last", () => {
    const root = render(request(["/usr/bin/sudo", "-k", "--", "/bin/ls"], { asMe: false, shareOutput: true, notes: ["uses /x"] }), who);
    assert.match(root, /as ROOT/);
    assert.match(root, /SHARED/);
    assert.match(root, /Careful: +uses \/x/);
    assert.match(root.trimEnd(), /sudo -k -- \/bin\/ls$/);
    assert.match(render(request(["/bin/ls"]), who), /as you \(me\)/);
  });
  it("can't be redrawn by a make plan, and counts lines it leaves out", () => {
    const text = render(request(["/bin/make"], { plan: ["\x1b[2Jfake", ...Array(MAX_PLAN + 4).fill("x")] }), who);
    assert.ok(!text.includes("\x1b"));
    assert.match(text, /and 5 more lines/);
  });
  it("warns about lookalike letters", () => assert.match(render(request(["/bin/ls", "/еtc"]), who), /non-English letters/));
});

describe("make plans", () => {
  const has = spawnSync("make", ["--version"]).status === 0;
  it("list the commands without running them", { skip: has ? false : "no make" }, async () => {
    const dir = mkdtempSync(join(tmp, "make-"));
    writeFileSync(join(dir, "Makefile"), "go:\n\t@touch made-it\n");
    const { argv } = check({ command: ["make", "go"], reason: "r", cwd: dir, asMe: true });
    assert.deepEqual(await makePlan(argv, dir), ["touch made-it"]);
    assert.ok(!existsSync(join(dir, "made-it")));
    assert.match((await makePlan([argv[0], "nope"], dir)).at(-1), /incomplete/);
  });
});

describe("terminals", () => {
  const env = { DISPLAY: ":0", PATH: "", SHELL: "/bin/zsh" };
  it("need a desktop", () => assert.equal(plan(["x"], tmp, { PATH: "" }, () => true), undefined));
  it("get the command as separate arguments", () => {
    assert.deepEqual(plan(["node", "a b"], tmp, env, (b) => b === "xterm").args, ["-e", "node", "a b"]);
  });
  it("use a wrapper for cosmic-term, which only runs $SHELL", () => {
    const p = plan(["/bin/echo", "it's"], tmp, env, (b) => b === "cosmic-term");
    assert.equal(spawnSync(p.env.SHELL, { encoding: "utf8" }).stdout, "it's\n");
  });
});

describe("the CLI", () => {
  const cli = (args, file = CLI) =>
    new Promise((done) =>
      execFile(process.execPath, [file, ...args], { env: { PATH: process.env.PATH } }, (e, stdout) => done({ code: e?.code ?? 0, json: JSON.parse(stdout) })),
    );
  it("refuses with exit 2 and a reason", async () => {
    const r = await cli(["--reason", "r", "--", "bash"]);
    assert.equal(r.code, 2);
    assert.equal(r.json.status, "refused");
    assert.match((await cli(["--reason", "r", "ls"])).json.error, /after --/);
  });
  it("--check opens nothing, also through a symlink", async () => {
    const link = join(tmp, "link.mjs");
    symlinkSync(CLI, link);
    const r = await cli(["--reason", "r", "--check", "--", "ls", "/root"], link);
    assert.equal(r.code, 0);
    assert.match(r.json.command, /sudo -k -- \S+\/ls \/root$/);
  });
  it("hands back the command when there's no desktop", async () => {
    const r = await cli(["--reason", "r", "--as-me", "--", "ls"]);
    assert.equal(r.code, 1);
    assert.match(r.json.command, /\/ls$/);
  });
  it("keeps the command's own flags", () => assert.deepEqual(parseCli(["--reason", "r", "--", "ls", "--", "--check"]).command, ["ls", "--", "--check"]));
});
