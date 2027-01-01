import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, it } from "node:test";

import { decode, encode, focusWindow, readString, titleMatches } from "../scripts/focus.mjs";
import { decide, findOrchestrator, launcher, liveSessions, ownSession, procInfo, takeClaim, underClaim } from "../scripts/orchestrator.mjs";

const script = join(fileURLToPath(import.meta.url), "..", "..", "scripts", "orchestrator.mjs");
const tmp = mkdtempSync(join(tmpdir(), "orchestrator-test-"));
after(() => rmSync(tmp, { recursive: true, force: true }));

const session = (pid, extra = {}) => ({ pid, procStart: "1", kind: "interactive", name: `s${pid}`, cwd: "/w", ...extra });
const claimOf = (s) => ({ pid: s.pid, procStart: s.procStart });

describe("decide", () => {
  const here = session(1, { cwd: tmp });
  const away = session(2);
  const held = session(3, { name: "something else" });
  const named = session(4, { name: "orchestrator" });

  it("focuses the claim's holder, whatever it is called", () => {
    const d = decide({ sessions: [here, held], claim: claimOf(held), own: here, home: tmp });
    assert.deepEqual(d, { action: "focus", session: held });
  });
  it("focuses a session with the name when there is no claim", () => {
    assert.equal(decide({ sessions: [here, named], claim: null, own: here, home: tmp }).session, named);
  });
  it("recognises itself, by claim or by name", () => {
    assert.equal(decide({ sessions: [away], claim: claimOf(away), own: away, home: tmp }).action, "self");
    assert.equal(decide({ sessions: [named], claim: null, own: named, home: tmp }).action, "self");
  });
  it("takes the role in the home folder and launches from anywhere else", () => {
    assert.equal(decide({ sessions: [here, away], claim: null, own: here, home: tmp }).action, "claim");
    assert.equal(decide({ sessions: [here, away], claim: null, own: away, home: tmp }).action, "launch");
    assert.equal(decide({ sessions: [], claim: null, own: undefined, home: tmp }).action, "launch");
  });
  it("ignores a claim from a process that is gone or whose pid was reused", () => {
    assert.equal(findOrchestrator([here], { pid: 99, procStart: "1" }), undefined);
    assert.equal(findOrchestrator([here], { pid: 1, procStart: "0" }), undefined);
  });
});

describe("takeClaim", () => {
  it("takes a free or stale claim, keeps its own, and yields to a live holder", () => {
    const file = join(tmp, "state", "claim.json");
    const [a, b] = [session(1), session(2)];
    assert.equal(takeClaim(file, a, [a, b]), true);
    assert.equal(takeClaim(file, a, [a, b]), true);
    assert.equal(takeClaim(file, b, [a, b]), false);
    assert.equal(takeClaim(file, b, [b]), true);
    assert.equal(JSON.parse(readFileSync(file, "utf8")).pid, 2);
  });
});

describe("sessions", () => {
  it("reads live sessions only, and finds the one it runs inside", () => {
    const dir = join(tmp, "sessions");
    mkdirSync(dir);
    const me = { pid: process.pid, procStart: procInfo(process.pid).start };
    writeFileSync(join(dir, `${process.pid}.json`), JSON.stringify(me));
    writeFileSync(join(dir, `${process.ppid}.json`), JSON.stringify({ pid: process.ppid, procStart: "0" }));
    writeFileSync(join(dir, "7.json"), "not json");
    const live = liveSessions(dir);
    assert.deepEqual(live, [me]);
    assert.equal(ownSession(live), live[0]);
    assert.equal(ownSession(live, process.ppid), undefined);
  });
});

describe("underClaim", () => {
  it("is true below the holder, and false elsewhere or for a reused pid", () => {
    const start = procInfo(process.ppid).start;
    assert.equal(underClaim({ pid: process.ppid, procStart: start }), true);
    assert.equal(underClaim({ pid: process.ppid, procStart: "0" }), false);
    assert.equal(underClaim({ pid: process.pid, procStart: procInfo(process.pid).start }, process.ppid), false);
    assert.equal(underClaim(null), false);
  });
});

describe("cli, inside a session", () => {
  const home = join(tmp, "home");
  const dir = join(home, ".claude", "sessions");
  mkdirSync(dir, { recursive: true });
  const me = { ...session(process.pid, { cwd: tmp }), procStart: procInfo(process.pid).start };
  writeFileSync(join(dir, `${process.pid}.json`), JSON.stringify(me));
  const env = { PATH: process.env.PATH, HOME: home, ORCHESTRATOR_HOME: tmp };
  const run = (args, input = "") => spawnSync(process.execPath, [script, ...args], { env, input, encoding: "utf8" });

  it("takes the role, sets the title once, and lets go at the end", () => {
    assert.match(run(["start"]).stdout, /^role: yours/);
    const prompt = JSON.stringify({ hook_event_name: "UserPromptSubmit" });
    assert.match(run(["hook"], prompt).stdout, /"sessionTitle":"orchestrator"/);
    assert.equal(run(["hook"], prompt).stdout, "");
    assert.match(run(["status"]).stdout, new RegExp(`^orchestrator: s${process.pid}`));
    run(["hook"], JSON.stringify({ hook_event_name: "SessionEnd" }));
    assert.match(run(["status"]).stdout, /^orchestrator: none/);
  });
  it("stays silent on a malformed event", () => {
    const r = run(["hook"], "nope");
    assert.deepEqual([r.status, r.stdout, r.stderr], [0, "", ""]);
  });
});

describe("launcher", () => {
  it("finds launch-project beside this skill, with what we import from it", async () => {
    const lib = await import(launcher());
    assert.equal(typeof lib.openWindow, "function");
    assert.equal(typeof lib.tmux, "function");
  });
});

describe("focus", () => {
  it("matches a session's title but not one that merely contains it", () => {
    for (const t of ["orchestrator", "✳ orchestrator", "⠂ orchestrator — COSMIC Terminal"]) assert.ok(titleMatches(t, "orchestrator"), t);
    for (const t of ["orchestrator-2", "✳ fix the orchestrator", "orchestrator.md - editor"]) assert.ok(!titleMatches(t, "orchestrator"), t);
  });
  it("splits events and keeps a partial one", () => {
    const whole = encode(2, 0, 7, "wl_seat", 9);
    const { events, rest } = decode(Buffer.concat([whole, whole.subarray(0, 6)]));
    assert.equal(events.length, 1);
    assert.equal(readString(events[0].body, 4), "wl_seat");
    assert.equal(rest.length, 6);
  });
  it("activates the matching window", async () => {
    const path = join(tmp, "wl");
    const seen = [];
    const server = createServer((c) => c.on("data", (d) => {
      for (const { id, opcode, body } of decode(d).events) {
        seen.push([id, opcode]);
        if (id !== 1 || opcode !== 0) continue;
        const sync = body.readUInt32LE(0);
        if (sync === 3) ["ext_foreign_toplevel_list_v1", "zcosmic_toplevel_info_v1", "zcosmic_toplevel_manager_v1", "wl_seat"].forEach((n, i) => c.write(encode(2, 0, i + 1, n, 2)));
        if (sync === 8) for (const [h, t] of [[0xff000000, "Files"], [0xff000001, "✳ orchestrator"]]) c.write(Buffer.concat([encode(4, 0, h), encode(h, 2, t)]));
        c.write(encode(sync, 0, 0));
      }
    }));
    await new Promise((r) => server.listen(path, r));
    const env = { WAYLAND_DISPLAY: path };
    assert.equal((await focusWindow(["orchestrator"], { env })).ok, true);
    assert.ok(seen.some(([id, op]) => id === 6 && op === 2));
    assert.equal((await focusWindow(["absent"], { env })).ok, false);
    server.close();
    assert.equal((await focusWindow(["x"], { env: {} })).ok, false);
  });
});
