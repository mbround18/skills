import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import {
  describeStatus,
  findMarkers,
  findRepos,
  main,
  normalize,
  propose,
  readChangelog,
  readInbox,
  scan,
  statusOf,
} from "../scripts/stopgaps.mjs";

const git = (cwd, ...args) => {
  const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
};
const put = (path, text) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
};
// The marker is assembled so this test file doesn't carry one itself.
const MARK = ["TODO", "(shared)"].join("");

describe("markers and names", () => {
  it("finds markers with or without the date, and drops trailing punctuation", () => {
    const text = `// ${MARK}: 2026-12-13-gc-build-dir-pass\nfoo\n# ${MARK}: mbr-imagegen. then prose\n${MARK}:<name> is not one`;
    assert.deepEqual(findMarkers(text), [
      { name: "2026-12-13-gc-build-dir-pass", line: 1 },
      { name: "mbr-imagegen", line: 3 },
    ]);
  });

  it("normalises a marker and an inbox file to the same key", () => {
    assert.equal(normalize("2026-12-13-gc-build-dir-pass"), "gc-build-dir-pass");
    assert.equal(normalize("gc-build-dir-pass."), "gc-build-dir-pass");
  });
});

describe("statusOf", () => {
  const changelog = readChangelog("# Changelog\n\n## [Unreleased]\n\n- thing (021)\n\n## [0.3.0] - 2026-12-10\n\n- auth (016)\n");
  const specs = [
    { dir: "016-auth-macros", num: "016", text: "**Input**: inbox proposal `2026-12-01-auth-macros`" },
    { dir: "020-gc-build-dir", num: "020", text: "**Input**: inbox proposal `2026-12-13-gc-build-dir-pass`" },
    { dir: "021-thing", num: "021", text: "**Input**: proposal `thing`" },
  ];
  const inbox = [{ file: "2026-12-14-mcp-tools.md", stem: "2026-12-14-mcp-tools" }];
  const ctx = { inbox, specs, changelog };

  it("walks the ladder: inbox, specced, landed, shipped, orphan", () => {
    assert.deepEqual(statusOf("mcp-tools", ctx), { state: "inbox", file: "2026-12-14-mcp-tools.md" });
    assert.deepEqual(statusOf("2026-12-13-gc-build-dir-pass", ctx), { state: "specced", spec: "020-gc-build-dir" });
    assert.deepEqual(statusOf("thing", ctx), { state: "landed", spec: "021-thing" });
    assert.deepEqual(statusOf("auth-macros", ctx), { state: "shipped", spec: "016-auth-macros", version: "v0.3.0" });
    assert.deepEqual(statusOf("mbr-imagegen", ctx), { state: "orphan" });
  });

  it("needs the name in backticks, so a passing mention of a crate isn't a spec", () => {
    const loose = [{ dir: "030-x", num: "030", text: "uses mbr-imagegen somewhere" }];
    assert.equal(statusOf("mbr-imagegen", { specs: loose }).state, "orphan");
  });

  it("tells the agent what to do next for each state", () => {
    assert.match(describeStatus({ state: "shipped", spec: "016-a", version: "v0.3.0" }), /switch to the shared version/);
    assert.match(describeStatus({ state: "orphan" }), /write one/);
  });
});

describe("against real folders", () => {
  let root, shared, consumer;
  before(() => {
    root = mkdtempSync(join(tmpdir(), "stopgaps-"));
    shared = join(root, "shared");
    put(join(shared, "specs", "inbox", "2026-12-14-mcp-tools.md"), "# Proposal: MCP tools\n\n**From**: thunder, 2026-12-14\n**Blocking**: no. a stopgap.\n");
    put(join(shared, "specs", "020-gc", "spec.md"), "proposal `2026-12-13-gc-pass`\n");
    put(join(shared, "CHANGELOG.md"), "## [Unreleased]\n\n## [0.3.0]\n\n- gc (020)\n");
    git(shared, "init", "-q");
    consumer = join(root, "apps", "consumer");
    put(join(consumer, "src", "lib.rs"), `// ${MARK}: 2026-12-13-gc-pass\n`);
    put(join(consumer, "src", "mcp.rs"), `// ${MARK}: mcp-tools\n`);
    put(join(consumer, "target", "junk.rs"), `// ${MARK}: ignored-by-git\n`);
    put(join(consumer, ".gitignore"), "target/\n");
    git(consumer, "init", "-q");
    git(consumer, "add", ".");
  });
  after(() => rmSync(root, { recursive: true, force: true }));

  it("finds repos, skipping the shared repo's own markers and ignored files", () => {
    assert.deepEqual(findRepos([root]).sort(), [consumer, shared].sort());
    const groups = scan({ roots: [root], shared });
    assert.deepEqual(groups.map((g) => [g.name, g.status.state]), [
      ["2026-12-13-gc-pass", "shipped"],
      ["mcp-tools", "inbox"],
    ]);
    assert.equal(groups[0].sites[0].file, "src/lib.rs");
  });

  it("reads specs from every branch and the changelog from the default one, whatever is checked out", () => {
    const g = (...a) => git(shared, "-c", "commit.gpgsign=false", "-c", "user.name=t", "-c", "user.email=t@t", ...a);
    g("add", "CHANGELOG.md", "specs/020-gc");
    g("commit", "-q", "-m", "base");
    g("branch", "-M", "main");
    g("switch", "-q", "-c", "030-mcp");
    put(join(shared, "specs", "030-mcp", "spec.md"), "proposal `2026-12-14-mcp-tools`\n");
    g("add", "specs/030-mcp");
    g("commit", "-q", "-m", "spec 030");
    g("switch", "-q", "-c", "unrelated", "main");
    const groups = scan({ roots: [root], shared });
    const state = (n) => groups.find((x) => x.name === n).status;
    assert.deepEqual(state("mcp-tools"), { state: "specced", spec: "030-mcp", ref: "030-mcp" });
    assert.equal(state("2026-12-13-gc-pass").state, "shipped");
    g("switch", "-q", "main");
  });

  it("reads the inbox", () => {
    assert.deepEqual(readInbox(shared), [{ file: "2026-12-14-mcp-tools.md", stem: "2026-12-14-mcp-tools", title: "MCP tools", from: "thunder, 2026-12-14", blocking: "no" }]);
  });

  it("propose writes one dated skeleton and the marker to use, and refuses a repeat", () => {
    const r = propose({ shared, name: "gc-variants", from: "skills", date: "2026-12-17" });
    assert.equal(r.file, join(shared, "specs", "inbox", "2026-12-17-gc-variants.md"));
    assert.equal(r.marker, `${MARK}: 2026-12-17-gc-variants`);
    const text = readFileSync(r.file, "utf8");
    for (const h of ["## Problem", "## Proposed API or behaviour", "## Consumer and call site", "## Acceptance criteria"]) assert.ok(text.includes(h), h);
    assert.match(text, /\*\*Blocking\*\*: no/);
    assert.throws(() => propose({ shared, name: "gc-variants", from: "skills", date: "2026-12-18" }), /already in the inbox/);
    assert.throws(() => propose({ shared, name: "Bad Name", from: "skills" }), /lowercase/);
    assert.throws(() => propose({ shared, name: "ok", from: undefined }), /--from/);
  });

  it("the CLI prints usage and fails on a bad command", () => {
    const lines = [];
    assert.equal(main(["nope", "--shared", shared], {}, (l) => lines.push(l)), 1);
    assert.match(lines.join("\n"), /usage:/);
    assert.equal(main(["scan", "--roots", root, "--shared", shared], {}, (l) => lines.push(l)), 0);
    assert.ok(lines.some((l) => /^mcp-tools \[(inbox|specced)\]/.test(l)));
  });
});
