// End to end: the CLI as an agent runs it, with a test standing in for the
// person at the browser. --no-open keeps a real browser out of it.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, it } from "node:test";

import { DEFAULT_OPTIONS, UsageError, openBrowser, outcomeJson, parseCli, parseOptions } from "../scripts/agent-confirm.mjs";

const CLI = fileURLToPath(new URL("../scripts/agent-confirm.mjs", import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), "agent-confirm-cli-"));
after(() => rmSync(tmp, { recursive: true, force: true }));

/**
 * Runs the CLI. `answer(url, csrf)` returns form fields to post once the
 * URL is announced; `signal` sends a signal instead.
 */
function run(args, { answer = null, signal = null, cli = CLI } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, "--no-open", ...args], { env: { ...process.env, AGENT_CONFIRM_NO_OPEN: "" } });
    let stdout = "";
    let stderr = "";
    let acted = false;
    child.stderr.on("data", async (chunk) => {
      stderr += chunk;
      const url = stderr.match(/^url: (\S+)$/m)?.[1];
      if (!url || acted) return;
      acted = true;
      if (signal) return child.kill(signal);
      if (!answer) return;
      const html = await (await fetch(url)).text();
      const csrf = html.match(/name="csrf" value="([0-9a-f]{32})"/)[1];
      await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", origin: new URL(url).origin },
        body: new URLSearchParams([["csrf", csrf], ...answer]),
      });
    });
    child.stdout.on("data", (c) => (stdout += c));
    child.on("close", (code) => resolve({ code, stdout, stderr, json: stdout.trim() ? JSON.parse(stdout.trim().split("\n").at(-1)) : null }));
  });
}

describe("option parsing", () => {
  it("defaults to Accept and Reject", () => {
    assert.deepEqual(
      parseOptions({}).map((o) => o.label),
      [...DEFAULT_OPTIONS],
    );
  });
  it("takes --option labels and --options-json objects", () => {
    assert.deepEqual(parseOptions({ option: [" Yes ", "No"] }), [
      { label: "Yes", description: null, recommended: false },
      { label: "No", description: null, recommended: false },
    ]);
    assert.deepEqual(parseOptions({ optionsJson: '[{"label":"Squash","description":"one commit","recommended":true},"Rebase"]' }), [
      { label: "Squash", description: "one commit", recommended: true },
      { label: "Rebase", description: null, recommended: false },
    ]);
  });
  it("allows a typed answer only with no options", () => {
    assert.deepEqual(parseOptions({ optionsJson: "[]", other: true }), []);
    assert.throws(() => parseOptions({ optionsJson: "[]" }), UsageError);
  });
  it("rejects bad options", () => {
    for (const bad of [
      { option: ["A"], optionsJson: '["B"]' },
      { optionsJson: "{" },
      { optionsJson: '{"label":"A"}' },
      { optionsJson: '[{"label":""}]' },
      { optionsJson: "[1]" },
      { optionsJson: '[{"label":"A","recommend":true}]' },
      { optionsJson: '[{"label":"A","recommended":"yes"}]' },
      { option: ["Same", "same"] },
      { optionsJson: '[{"label":"A","recommended":true},{"label":"B","recommended":true}]' },
      { option: Array.from({ length: 51 }, (_, i) => `o${i}`) },
      { option: ["x".repeat(201)] },
    ]) {
      assert.throws(() => parseOptions(bad), UsageError, JSON.stringify(bad).slice(0, 80));
    }
    assert.equal(parseOptions({ optionsJson: '[{"label":"A","recommended":true},{"label":"B","recommended":true}]', multi: true }).length, 2);
  });
});

describe("parseCli", () => {
  it("parses a question", () => {
    const o = parseCli(["--title", "Push?", "--description", "to **main**", "--timeout", "1.5", "--multi", "--other", "--no-open"]);
    assert.equal(o.spec.title, "Push?");
    assert.equal(o.spec.description, "to **main**");
    assert.equal(o.timeoutMs, 1500);
    assert.ok(o.spec.multi && o.spec.other && !o.open);
  });
  it("reads the description from a file or stdin", () => {
    const f = join(tmp, "d.md");
    writeFileSync(f, "# Context\nlong text\n");
    assert.equal(parseCli(["--title", "T", "--description-file", f]).spec.description, "# Context\nlong text");
    assert.equal(parseCli(["--title", "T", "--description-file", "-"], { stdin: () => "from stdin" }).spec.description, "from stdin");
  });
  it("rejects bad input", () => {
    for (const args of [[], ["--title", " "], ["--title", "T", "--timeout", "0"], ["--title", "T", "--timeout", "99999999"], ["--title", "T", "--port", "70000"], ["--title", "T", "--bogus"], ["--title", "T", "--description", "a", "--description-file", "b"], ["--title", "T", "--description-file", join(tmp, "missing")]]) {
      assert.throws(() => parseCli(args), UsageError, args.join(" "));
    }
  });
});

describe("outcomeJson", () => {
  it("prints the answer, or a null answer with the reason", () => {
    assert.equal(outcomeJson({ answered: true, answer: "Accept", choices: ["Accept"], other: null }), '{"answer":"Accept","choices":["Accept"],"other":null}');
    assert.equal(outcomeJson({ answered: false, reason: "timeout" }), '{"answer":null,"reason":"timeout"}');
  });
});

describe("openBrowser", () => {
  it("does nothing on Linux without a display", () => {
    assert.equal(openBrowser("http://127.0.0.1:1/x", "linux", {}), false);
  });
});

describe("CLI", () => {
  it("prints the answer as one JSON line and exits 0", async () => {
    const r = await run(["--title", "Delete the old logs?"], { answer: [["choice", "0"]] });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, '{"answer":"Accept","choices":["Accept"],"other":null}\n');
    assert.match(r.stderr, /^url: http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}$/m);
  });

  it("returns several choices and a typed answer", async () => {
    const r = await run(["--title", "Which?", "--option", "A", "--option", "B", "--option", "C", "--multi", "--other"], {
      answer: [["choice", "0"], ["choice", "2"], ["other_text", "and D"]],
    });
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(r.json, { answer: "A, C, and D", choices: ["A", "C"], other: "and D" });
  });

  it("times out as a non-zero no-answer, never a yes", async () => {
    const r = await run(["--title", "Push?", "--timeout", "0.3"]);
    assert.equal(r.code, 3);
    assert.deepEqual(r.json, { answer: null, reason: "timeout" });
    assert.match(r.stderr, /not a yes/);
  });

  it("reports a dismissal as no answer", async () => {
    const r = await run(["--title", "Push?"], { answer: [["action", "dismiss"]] });
    assert.equal(r.code, 3);
    assert.deepEqual(r.json, { answer: null, reason: "dismissed" });
  });

  it("reports being interrupted as no answer", async () => {
    const r = await run(["--title", "Push?"], { signal: "SIGTERM" });
    assert.equal(r.code, 3);
    assert.deepEqual(r.json, { answer: null, reason: "interrupted" });
  });

  it("exits 2 with a JSON line on a usage error", async () => {
    const r = await run(["--option", "A"]);
    assert.equal(r.code, 2);
    assert.equal(r.json.answer, null);
    assert.equal(r.json.reason, "usage");
  });

  it("runs through a symlink, as an installed skill does", async () => {
    const link = join(tmp, "agent-confirm.mjs");
    symlinkSync(CLI, link);
    const r = await run(["--title", "Via link?"], { answer: [["choice", "1"]], cli: link });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.json.answer, "Reject");
  });
});
