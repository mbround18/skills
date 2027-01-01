import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { afterEach, beforeEach, describe, it } from "node:test";
import { SUGGESTED, Sandbox, TYPED, ids, item, why } from "./sandbox.mjs";

let box;
beforeEach(() => {
  box = new Sandbox();
});
afterEach(() => box.end());

describe("a finished session", () => {
  it("goes with everything it left, except what needs a yes", async () => {
    const dir = box.feature("done");
    const s = box.session("done-1", dir);
    box.compose("done", dir);
    box.write(dir, { "config/manifest.json": "{}" });
    const r = await box.report("session", "done-1");
    const verdicts = Object.fromEntries(r.items.map((i) => [i.id, i.verdict]));
    assert.deepEqual(verdicts, {
      "session:done-1": "safe",
      "container:done-db-0": "safe",
      "network:done_default": "safe",
      "volume:done_data": "yes",
      [`worktree:${dir}`]: "safe",
      "branch:done": "safe",
      "remote:done": "yes",
    });
    assert.equal(item(r, "volume:done_data").bytes, 2_500_000);
    assert.deepEqual(item(r, `worktree:${dir}`).facts.generated, ["config/manifest.json"]);
    assert.equal(s.alive(), true, "a report changes nothing");

    const out = await box.run();
    assert.equal(out.code, 0);
    assert.deepEqual(ids(out.removed), ["session:done-1", "container:done-db-0", "network:done_default", `worktree:${dir}`, "branch:done"]);
    assert.deepEqual(out.kept.map((k) => [k.id, k.code]), [["volume:done_data", "needs_yes"], ["remote:done", "needs_yes"]]);
    assert.ok(out.bytes_freed > 0);
    assert.equal(s.alive(), false);
    assert.equal(existsSync(dir), false);
    assert.deepEqual(box.branches(), ["main"]);
  });

  it("is never closed while busy, waiting or unknown, even with a yes", async () => {
    const dir = box.feature("busy");
    box.compose("busy", dir);
    const s = box.session("busy-1", dir, { status: "busy" });
    for (const status of ["busy", "waiting", "something-new"]) {
      s.setStatus(status);
      const r = await box.report("session", "busy-1");
      assert.equal(item(r, "session:busy-1").verdict, "keep", status);
      assert.deepEqual(r.items.filter((i) => i.verdict === "safe"), [], "nothing under it goes either");
      assert.equal(item(r, "volume:busy_data").verdict, "keep");
      const out = await box.run("session:busy-1");
      assert.equal(out.code, 1);
      assert.equal(out.code && out.error.includes("stays whatever the answer"), true);
    }
    assert.equal(s.alive(), true);
  });

  it("isn't closed when it went to work after the report", async () => {
    const dir = box.feature("woke");
    const s = box.session("woke-1", dir);
    await box.report("session", "woke-1");
    s.setStatus("busy");
    const out = await box.run();
    assert.equal(out.code, 2);
    assert.equal(why(out, "session:woke-1").code, "changed");
    assert.equal(why(out, `worktree:${dir}`).code, "blocked");
    assert.equal(s.alive(), true);
    assert.equal(existsSync(dir), true);
  });

  it("with the user's unsent text needs a yes for it by name", async () => {
    const dir = box.feature("typed");
    const s = box.session("typed-1", dir, { screen: TYPED });
    const r = await box.report("session", "typed-1");
    assert.equal(item(r, "session:typed-1").verdict, "yes");
    assert.equal(item(r, "session:typed-1").facts.unsent, "also fix the footer");
    const no = await box.run("remote:typed");
    assert.equal(why(no, "session:typed-1").code, "needs_yes");
    assert.equal(s.alive(), true);
    await box.report("session", "typed-1");
    const yes = await box.run("session:typed-1");
    assert.equal(ids(yes.removed)[0], "session:typed-1");
    assert.equal(s.alive(), false);
  });

  it("isn't held back by text Claude only suggested", async () => {
    box.session("dim-1", box.feature("dim"), { screen: SUGGESTED });
    const s = item(await box.report("session", "dim-1"), "session:dim-1");
    assert.deepEqual([s.verdict, s.facts.unsent], ["safe", null]);
  });

  it("isn't forced on an old yes once other text was typed", async () => {
    const s = box.session("more-1", box.feature("more"), { screen: TYPED });
    await box.report("session", "more-1");
    box.state((st) => (st.sessions[0].screen = TYPED.replace("footer", "header")));
    const out = await box.run("session:more-1");
    assert.equal(why(out, "session:more-1").code, "changed");
    assert.equal(s.alive(), true);
  });

  it("leaves the other sessions in the same folder alone", async () => {
    const dir = box.feature("pair");
    box.session("pair-1", dir);
    const other = box.session("pair-2", dir);
    const r = await box.report("session", "pair-1");
    assert.equal(item(r, "session:pair-2").verdict, "keep");
    await box.run();
    assert.equal(other.alive(), true);
    assert.equal(existsSync(dir), true);
  });
});
