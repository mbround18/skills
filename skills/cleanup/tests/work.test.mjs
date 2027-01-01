import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { Sandbox, item, why } from "./sandbox.mjs";

let box;
beforeEach(() => {
  box = new Sandbox();
});
afterEach(() => box.end());

describe("work that isn't on the default branch", () => {
  it("stays: commits, and uncommitted and ignored files", async () => {
    const open = box.feature("open", { land: null });
    const dirty = box.feature("dirty");
    const secret = box.feature("secret");
    box.write(dirty, { "notes.txt": "x" });
    box.write(secret, { ".env": "KEY=x" });
    const r = await box.report("project", box.repo);
    const wt = (d) => item(r, `worktree:${d}`);
    assert.deepEqual([open, dirty, secret].map((d) => wt(d).verdict), ["keep", "keep", "keep"]);
    assert.equal(wt(open).facts.commits.length, 2);
    assert.deepEqual(wt(dirty).facts.uncommitted, ["notes.txt"]);
    assert.deepEqual(wt(secret).facts.ignored, [".env"]);
    assert.deepEqual(["branch:open", "remote:open", "branch:dirty"].map((i) => item(r, i).verdict), ["keep", "keep", "keep"]);
    await box.run();
    for (const d of [open, dirty, secret]) assert.equal(existsSync(d), true);
    assert.deepEqual(box.branches(), ["dirty", "main", "open", "secret"]);
  });

  it("stays when it was written between the report and the run", async () => {
    const edited = box.feature("edited");
    const committed = box.feature("committed");
    await box.report("project", box.repo);
    box.write(edited, { "late.txt": "x" });
    box.commit(committed, { "late.txt": "x" });
    const out = await box.run();
    assert.equal(out.code, 2);
    for (const d of [edited, committed]) {
      assert.equal(why(out, `worktree:${d}`).code, "changed");
      assert.equal(existsSync(join(d, "late.txt")), true);
    }
    assert.deepEqual(box.branches(), ["committed", "edited", "main"]);
  });

  it("includes a generated file that changed between the report and the run", async () => {
    const dir = box.feature("gen");
    box.write(dir, { "config/manifest.json": "{}" });
    assert.equal(item(await box.report("worktree", dir), `worktree:${dir}`).verdict, "safe");
    box.write(dir, { "config/manifest.json": "{ edited by hand }" });
    const out = await box.run();
    assert.equal(why(out, `worktree:${dir}`).code, "changed");
    assert.equal(readFileSync(join(dir, "config/manifest.json"), "utf8"), "{ edited by hand }");
  });

  it("includes a file named like a generated one that isn't declared", async () => {
    const dir = box.feature("guess");
    box.write(dir, { "manifest.json": "{}" });
    assert.equal(item(await box.report("worktree", dir), `worktree:${dir}`).verdict, "keep");
  });
});
