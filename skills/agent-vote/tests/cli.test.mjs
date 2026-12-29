import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { EXIT, openBrowser, parseCli } from "../scripts/agent-vote.mjs";
import { UsageError } from "../scripts/gallery.mjs";

const SCRIPT = fileURLToPath(new URL("../scripts/agent-vote.mjs", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "agent-vote-cli-"));
after(() => rmSync(dir, { recursive: true, force: true }));
for (const f of ["a.png", "b.png", "ref.png"]) writeFileSync(join(dir, f), "x");

function run(args, { onUrl, input, script = SCRIPT } = {}) {
  const child = spawn(process.execPath, [script, ...args], { cwd: dir, env: { ...process.env, AGENT_VOTE_NO_OPEN: "1" } });
  let out = "";
  let err = "";
  child.stdout.on("data", (c) => (out += c));
  child.stderr.on("data", (c) => {
    err += c;
    const url = err.match(/^url: (\S+)$/m)?.[1];
    if (url && onUrl) {
      const f = onUrl;
      onUrl = null;
      f(url, child);
    }
  });
  child.stdin.end(input ?? "");
  return new Promise((r) => child.on("close", (code) => r({ code, err, lines: out.trimEnd().split("\n"), json: JSON.parse(out) })));
}

test("the short form describes a whole gallery", () => {
  const o = parseCli(["--title", "T", "--reference", "ref.png", "--question", "Go on?", "a.png", "b.png"], { cwd: dir, env: {} });
  assert.equal(o.gallery.groups[0].reference.length, 1);
  assert.equal(o.gallery.question.text, "Go on?");
  assert.equal(o.open, true);
  assert.equal(parseCli(["--title", "T", "a.png"], { cwd: dir, env: { AGENT_VOTE_NO_OPEN: "1" } }).open, false);
  for (const bad of [[], ["a.png"], ["--title", "T"], ["--title", "T", "--timeout", "0", "a.png"], ["--gallery", "g.json", "--title", "T"], ["--nope"]]) {
    assert.throws(() => parseCli(bad, { cwd: dir, env: {} }), UsageError);
  }
});

test("answered: one JSON line and exit 0, also through a symlink", async () => {
  const link = join(dir, "linked.mjs");
  symlinkSync(SCRIPT, link);
  const r = await run(["--gallery", "-"], {
    script: link,
    input: JSON.stringify({ title: "T", items: ["a.png", "b.png"] }),
    async onUrl(url) {
      const csrf = (await (await fetch(url)).text()).match(/"csrf":"(\w+)"/)[1];
      await fetch(`${url}/submit`, { method: "POST", headers: { origin: new URL(url).origin, "content-type": "application/json" }, body: JSON.stringify({ csrf, votes: [{ id: "b.png", vote: "down", note: "blurry" }] }) });
    },
  });
  assert.equal(r.code, EXIT.ANSWERED);
  assert.equal(r.lines.length, 1);
  assert.deepEqual(r.json, {
    votes: [{ id: "a.png", vote: null, note: null }, { id: "b.png", vote: "down", note: "blurry" }],
    counts: { up: 0, down: 1, unvoted: 1 },
    overall: null,
  });
});

test("timeout and interruption are no answer, exit 3", async () => {
  const [late, stopped] = await Promise.all([run(["--title", "T", "--timeout", "0.4", "a.png"]), run(["--title", "T", "a.png"], { onUrl: (_, child) => child.kill("SIGTERM") })]);
  assert.deepEqual([late.code, late.json], [EXIT.NO_ANSWER, { votes: null, reason: "timeout" }]);
  assert.deepEqual([stopped.code, stopped.json], [EXIT.NO_ANSWER, { votes: null, reason: "interrupted" }]);
  assert.match(late.err, /not a vote or a yes/);
});

test("a mistake is exit 2 with the reason", async () => {
  const r = await run(["--title", "T", "gone.png"]);
  assert.equal(r.code, EXIT.USAGE);
  assert.equal(r.json.reason, "usage");
  assert.match(r.json.error, /gone\.png/);
});

test("no display, no browser", () => assert.equal(openBrowser("http://127.0.0.1/", "linux", {}), false));
