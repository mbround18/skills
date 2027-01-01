import assert from "node:assert/strict";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { Sandbox, item, why } from "./sandbox.mjs";

let box;
beforeEach(() => {
  box = new Sandbox();
});
afterEach(() => box.end());

describe("docker", () => {
  it("only offers what compose started from that exact folder", async () => {
    const dir = box.feature("app");
    box.compose("app", dir);
    box.compose("app-look-alike", `${dir}-2`);
    box.compose("below", join(dir, "sub"), { running: false });
    const r = await box.report("worktree", dir);
    assert.equal(r.items.some((i) => i.name.includes("look-alike")), false);
    assert.equal(item(r, "container:below-db-2").verdict, "keep");
    assert.equal(item(r, "volume:below_data"), undefined);
    await box.run("volume:app_data");
    const left = box.state({});
    assert.deepEqual(left.containers.map((c) => c.project), ["app-look-alike", "below"]);
    assert.deepEqual(left.volumes.map((v) => v.name), ["app-look-alike_data", "below_data"]);
  });

  it("keeps networks and volumes of a project another folder uses too", async () => {
    const dir = box.feature("shared");
    box.compose("shared", dir);
    box.compose("shared", join(box.root, "elsewhere"));
    const r = await box.report("worktree", dir);
    for (const id of ["network:shared_default", "volume:shared_data"]) assert.equal(item(r, id).verdict, "keep", id);
  });

  it("keeps a network another project's container joined", async () => {
    const dir = box.feature("host");
    box.compose("host", dir);
    box.compose("guest", join(box.root, "guest"));
    box.state((s) => (s.networks[0].guests = ["guest-db-1"]));
    const n = item(await box.report("worktree", dir), "network:host_default");
    assert.deepEqual([n.verdict, n.reason], ["keep", "guest-db-1 is connected to it"]);
  });

  it("removes a volume only when it was named, and only that one", async () => {
    const dir = box.feature("vol");
    box.compose("vol", dir);
    box.compose("vol-two", dir);
    await box.report("worktree", dir);
    const wrong = await box.run("volume:vol");
    assert.equal(wrong.error, '"volume:vol" isn\'t in the report');
    assert.equal(box.state({}).containers.length, 2, "a wrong yes stops everything");
    const out = await box.run("volume:vol_data");
    assert.equal(why(out, "volume:vol-two_data").code, "needs_yes");
    assert.deepEqual(box.state({}).volumes.map((v) => v.name), ["vol-two_data"]);
  });

  it("keeps a volume or container that was made again since the report", async () => {
    const dir = box.feature("again");
    box.compose("again", dir);
    await box.report("worktree", dir);
    box.state((s) => {
      s.containers[0].started = "t2";
      s.volumes[0].created = "t2";
    });
    const out = await box.run("volume:again_data");
    assert.equal(why(out, "container:again-db-0").code, "changed");
    assert.equal(why(out, "volume:again_data").code, "blocked");
    assert.equal(box.state({}).containers[0].running, true);
  });

  it("doesn't call a volume gone when only its containers are", async () => {
    const dir = box.feature("orphan");
    box.compose("orphan", dir);
    await box.report("worktree", dir);
    await box.run();
    const out = await box.run("volume:orphan_data");
    assert.equal(why(out, "volume:orphan_data").code, "changed");
    assert.equal(box.state({}).volumes.length, 1);
  });

  it("asks before stopping containers of a folder that stays", async () => {
    box.compose("main", box.repo);
    const r = await box.report("project", "repo");
    assert.equal(item(r, "container:main-db-0").verdict, "yes");
    await box.run();
    assert.equal(box.state({}).containers[0].running, true);
  });

  it("says so when docker doesn't answer", async () => {
    box.state({ dockerDown: true });
    assert.match((await box.report("project", "repo")).notes[0], /weren't checked/);
  });
});
