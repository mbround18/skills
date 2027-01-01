import assert from "node:assert/strict";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { IDLE, Sandbox, ids, item, why } from "./sandbox.mjs";

let box;
beforeEach(() => {
  box = new Sandbox();
});
afterEach(() => box.end());

describe("the command", () => {
  it("documents its shape by keeping it", async () => {
    const dir = box.feature("shape");
    const r = await box.report("worktree", dir);
    assert.deepEqual(Object.keys(r), ["schema", "created", "target", "base", "summary", "items", "notes", "code"]);
    for (const i of r.items) assert.deepEqual(Object.keys(i).sort(), ["after", "bytes", "facts", "fingerprint", "id", "kind", "name", "reason", "verdict"]);
    const out = await box.run();
    assert.deepEqual(Object.keys(out), ["schema", "target", "removed", "kept", "gone", "bytes_freed", "ok", "code"]);
  });

  it("removes nothing a report was edited to allow", async () => {
    const dir = box.feature("forged", { land: null });
    const r = await box.report("project", box.repo);
    for (const i of r.items) i.verdict = "safe";
    writeFileSync(box.file, JSON.stringify(r));
    const out = await box.run();
    assert.deepEqual(out.removed, []);
    assert.equal(existsSync(dir), true);
  });

  it("drops only the record of a worktree whose folder is already gone", async () => {
    const dir = box.feature("lost");
    const other = box.feature("lost-too");
    rmSync(dir, { recursive: true });
    await box.report("project", box.repo);
    rmSync(other, { recursive: true });
    const out = await box.run();
    assert.ok(ids(out.removed).includes(`worktree:${dir}`));
    assert.equal(why(out, `worktree:${other}`).code, "changed");
  });

  it("keeps a worktree some other program is using", async () => {
    const dir = box.feature("used");
    box.session("not-it", dir);
    box.state({ sessions: [] });
    const r = await box.report("worktree", dir);
    assert.equal(item(r, `worktree:${dir}`).verdict, "keep");
    assert.equal(r.items.filter((i) => i.kind === "process").length, 1);
  });

  it("gives errors a code", async () => {
    const code = async (...a) => JSON.parse((await box.cli(...a, "--json")).stdout).code;
    assert.equal(await code("report", "session", "nope"), "no_session");
    assert.equal(await code("report", "worktree", box.repo), "main_checkout");
    assert.equal(await code("report", "project", "nope"), "no_project");
    assert.equal(await code("run", join(box.root, "state.json")), "bad_report");
    assert.equal(await code("run"), "usage");
  });

  it("prints plain sentences", async () => {
    box.session("text-1", box.feature("text"), { screen: IDLE });
    const text = (await box.cli("report", "session", "text-1")).stdout;
    assert.match(text, /Nothing was changed\./);
    assert.match(text, /- session text-1: it's idle and nothing in it would be lost\.\n {2}State: idle\./);
  });
});
