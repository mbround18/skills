import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { Sandbox, ids, item, why } from "./sandbox.mjs";

let box;
beforeEach(() => {
  box = new Sandbox();
});
afterEach(() => box.end());

describe("branches", () => {
  it("counts a squash merge as landed, and deletes the remote one only on a yes", async () => {
    box.feature("squashed");
    await box.report("project", box.repo);
    const out = await box.run("remote:squashed");
    assert.equal(out.code, 0);
    assert.deepEqual(ids(out.removed).slice(-2), ["branch:squashed", "remote:squashed"]);
    assert.equal(box.git(box.repo, "ls-remote", "--heads", "origin", "squashed"), "");
  });

  it("keeps a squash-merged branch git itself won't delete, and says so", async () => {
    const dir = box.feature("pruned");
    box.git(box.repo, "push", "-q", "origin", "--delete", "pruned");
    const r = await box.report("project", box.repo);
    assert.match(item(r, "branch:pruned").reason, /squash merge, which git can't confirm/);
    await box.run();
    assert.equal(existsSync(dir), false);
    assert.deepEqual(box.branches(), ["main", "pruned"]);
  });

  it("keeps a remote branch that moved since it was fetched", async () => {
    box.feature("moved");
    await box.report("project", box.repo);
    const clone = join(box.root, "clone");
    box.git(box.root, "clone", "-q", "-b", "moved", box.origin, clone);
    box.commit(clone, { "theirs.txt": "x" });
    box.git(clone, "push", "-q");
    const out = await box.run("remote:moved");
    assert.equal(why(out, "remote:moved").code, "changed");
    assert.notEqual(box.git(box.repo, "ls-remote", "--heads", "origin", "moved"), "");
  });

  it("never touches protected branches, tags, stashes or the main checkout", async () => {
    for (const b of ["develop", "release/1.0", "keepme", "old"]) box.git(box.repo, "branch", b);
    box.git(box.repo, "push", "-q", "origin", "develop");
    box.git(box.repo, "tag", "v1");
    box.write(box.repo, { "app.txt": "stashed\n" });
    box.git(box.repo, "stash");
    const r = await box.report("project", box.repo);
    for (const id of ["branch:main", "branch:develop", "branch:release/1.0", "branch:keepme", "remote:main", "remote:develop", "stash", `worktree:${box.repo}`])
      assert.equal(item(r, id).verdict, "keep", id);
    const out = await box.run();
    assert.deepEqual(ids(out.removed), ["branch:old"]);
    assert.equal(box.git(box.repo, "tag"), "v1");
    assert.match(box.git(box.repo, "stash", "list"), /stash@\{0\}/);
    assert.equal(existsSync(join(box.repo, "app.txt")), true);
  });
});
