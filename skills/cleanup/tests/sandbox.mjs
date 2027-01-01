// A throwaway world for one test: a repository with a bare origin, a fake docker and
// tmux that keep their state in a file, a git that logs how it was called, and a
// session registry of its own. Nothing here can reach the real ones.

import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../scripts/cleanup.mjs", import.meta.url));
const REAL_GIT = process.env.PATH.split(delimiter).map((d) => join(d, "git")).find(existsSync);

const FAKE = `
const { appendFileSync, readFileSync, writeFileSync } = require("node:fs");
const [, , tool, root, ...args] = process.argv;
const file = root + "/state.json";
const state = JSON.parse(readFileSync(file, "utf8"));
const save = () => writeFileSync(file, JSON.stringify(state));
const out = (x) => process.stdout.write(typeof x === "string" ? x + "\\n" : JSON.stringify(x) + "\\n");
const fail = (why) => { process.stderr.write(why + "\\n"); process.exit(1); };
const lines = (list) => list.length && out(list.join("\\n"));
appendFileSync(root + "/" + tool + ".log", args.join(" ") + "\\n");

if (tool === "tmux") {
  const at = args[args.indexOf("-t") + 1]?.replace(/^=|:$/g, "");
  const s = state.sessions.find((x) => x.name === at);
  if (args[0] === "list-panes") lines(state.sessions.map((x) => [x.pid, x.name, x.dir, ""].join("\\t")));
  else if (args[0] === "capture-pane") s ? out(s.screen) : fail("no such pane");
  else if (args[0] === "kill-session") { process.kill(s.pid, "SIGKILL"); state.sessions = state.sessions.filter((x) => x !== s); save(); }
  else fail("fake tmux: " + args.join(" "));
  process.exit(0);
}

if (state.dockerDown) fail("Cannot connect to the Docker daemon");
const P = "com.docker.compose.project";
const filter = args[args.indexOf("--filter") + 1] ?? "";
const [cmd, sub] = args;
const names = args.slice(2).filter((a) => !a.startsWith("-"));
const byProject = (list) => list.filter((x) => filter === "label=" + P + "=" + x.project);
const find = (list, key) => list.find((x) => x.id === key || x.name === key);
if (cmd === "ps" && args.includes("--format")) lines(state.containers.filter((c) => c.running).map((c) => c.name + "\\t" + c.folder));
else if (cmd === "ps") lines(state.containers.filter((c) => filter.startsWith("volume=") ? c.volumes.includes(filter.slice(7)) : true).map((c) => c.id));
else if (cmd === "container") out(names.map((n) => find(state.containers, n)).filter(Boolean).map((c) => ({
  Id: c.id, Name: "/" + c.name, SizeRw: 1000, State: { Running: c.running, StartedAt: c.started },
  Config: { Labels: { [P]: c.project, [P + ".working_dir"]: c.folder } },
  Mounts: c.volumes.map((v) => ({ Type: "volume", Name: v })) })));
else if (cmd === "network" && sub === "ls") lines(byProject(state.networks).map((n) => n.id));
else if (cmd === "volume" && sub === "ls") lines(byProject(state.volumes).map((v) => v.name));
else if (sub === "inspect") {
  const list = names.map((n) => find(state[cmd + "s"], n)).filter(Boolean);
  out(list.map((x) => cmd === "network"
    ? { Id: x.id, Name: x.name, Labels: { [P]: x.project }, Containers: Object.fromEntries(state.containers.filter((c) => c.running && (c.project === x.project || x.guests?.includes(c.name))).map((c) => [c.id, {}])) }
    : { Name: x.name, CreatedAt: x.created, Labels: x.project ? { [P]: x.project } : null }));
  if (!list.length) process.exit(1);
}
else if (cmd === "system") out(state.volumes.map((v) => ({ Name: v.name, Size: "2.5MB" })));
else if (cmd === "stop") { find(state.containers, sub).running = false; save(); }
else if (cmd === "rm") {
  const c = find(state.containers, sub);
  if (c.running) fail("container is running");
  state.containers = state.containers.filter((x) => x !== c); save();
}
else if (sub === "rm") {
  const list = cmd + "s";
  const x = find(state[list], names[0]);
  if (cmd === "volume" && state.containers.some((c) => c.volumes.includes(x.name))) fail("volume is in use");
  state[list] = state[list].filter((y) => y !== x); save();
}
else fail("fake docker: " + args.join(" "));
`;

const RULE = "─".repeat(40);
export const IDLE = `${RULE}\n❯ \n${RULE}`;
export const TYPED = `${RULE}\n❯ also fix the footer\n${RULE}`;
/** A suggestion Claude drew itself: the same place, but dim. */
export const SUGGESTED = `${RULE}\n❯ \x1b[2mrun the tests\x1b[0m\n${RULE}`;

export class Sandbox {
  constructor() {
    this.root = realpathSync(mkdtempSync(join(tmpdir(), "cleanup-")));
    this.repo = join(this.root, "repo");
    this.origin = join(this.root, "origin.git");
    this.procs = [];
    const bin = join(this.root, "bin");
    for (const d of [bin, this.repo, join(this.root, "claude", "sessions")]) mkdirSync(d, { recursive: true });
    writeFileSync(join(this.root, "fake.cjs"), FAKE);
    for (const t of ["docker", "tmux"]) writeFileSync(join(bin, t), `#!/bin/sh\nexec "${process.execPath}" "${this.root}/fake.cjs" ${t} "${this.root}" "$@"\n`, { mode: 0o755 });
    writeFileSync(join(bin, "git"), `#!/bin/sh\necho "$*" >> "${this.root}/git.log"\nexec "${REAL_GIT}" "$@"\n`, { mode: 0o755 });
    writeFileSync(join(this.root, "gitconfig"), "[user]\nname = Test\nemail = test@example.com\n[commit]\ngpgsign = false\n");
    this.env = {
      ...process.env,
      PATH: `${bin}${delimiter}${process.env.PATH}`,
      CLAUDE_CONFIG_DIR: join(this.root, "claude"),
      LAUNCH_PROJECT_ROOTS: this.root,
      GIT_CONFIG_GLOBAL: join(this.root, "gitconfig"),
      GIT_CONFIG_NOSYSTEM: "1",
    };
    delete this.env.LAUNCH_PROJECT_TMUX_SOCKET;
    this.state({ sessions: [], containers: [], networks: [], volumes: [] });
    this.git(this.root, "init", "-q", "--bare", "-b", "main", this.origin);
    this.git(this.repo, "init", "-q", "-b", "main");
    this.git(this.repo, "remote", "add", "origin", this.origin);
    this.commit(this.repo, { ".gitignore": "node_modules/\n.env\n", "app.txt": "1\n", ".cleanup.json": '{"generated":["config/manifest.json"],"protected":["keepme"]}' });
    this.git(this.repo, "push", "-q", "-u", "origin", "main");
    this.git(this.repo, "remote", "set-head", "origin", "main");
  }
  git(dir, ...args) {
    const r = spawnSync(REAL_GIT, args, { cwd: dir, env: this.env, encoding: "utf8" });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
    return r.stdout.trim();
  }
  commit(dir, files) {
    this.write(dir, files);
    this.git(dir, "add", ...Object.keys(files));
    this.git(dir, "commit", "-q", "-m", `change ${Object.keys(files).join(" ")}`);
  }
  write(dir, files) {
    for (const [f, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, f)), { recursive: true });
      writeFileSync(join(dir, f), text);
    }
  }
  /** Reads the fakes' state, or changes it: an object is merged, a function edits it. */
  state(change) {
    const file = join(this.root, "state.json");
    const now = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
    if (typeof change === "function") change(now);
    else Object.assign(now, change);
    writeFileSync(file, JSON.stringify(now));
    return now;
  }
  /** A pushed feature branch in its own worktree, landed on main as a squash merge unless told otherwise. */
  feature(name, { land = "squash" } = {}) {
    const dir = join(this.root, name);
    this.git(this.repo, "worktree", "add", "-q", "-b", name, dir);
    this.commit(dir, { [`${name}.txt`]: "one\n" });
    this.commit(dir, { [`${name}.txt`]: "two\n" });
    this.git(dir, "push", "-q", "-u", "origin", name);
    if (land) {
      this.git(this.repo, "merge", "-q", ...(land === "squash" ? ["--squash"] : ["--no-ff"]), name);
      if (land === "squash") this.git(this.repo, "commit", "-q", "-m", `${name} (#1)`);
      this.git(this.repo, "push", "-q", "origin", "main");
    }
    return dir;
  }
  /** A process standing in for Claude Code in `dir`, known to the fake tmux and the registry. */
  session(name, dir, { status = "idle", screen = IDLE } = {}) {
    const p = spawn("sleep", ["300"], { cwd: dir, stdio: "ignore" });
    this.procs.push(p);
    const start = readFileSync(`/proc/${p.pid}/stat`, "utf8").split(") ").at(-1).split(" ")[19];
    const entry = { pid: p.pid, procStart: start, cwd: dir, name };
    const setStatus = (s) => writeFileSync(join(this.root, "claude", "sessions", `${p.pid}.json`), JSON.stringify({ ...entry, status: s }));
    setStatus(status);
    this.state((s) => s.sessions.push({ name, dir, pid: p.pid, screen }));
    return { pid: p.pid, setStatus, alive: () => p.exitCode === null && p.signalCode === null };
  }
  /** A compose project with one container, network and volume, started from `folder`. */
  compose(project, folder, { running = true } = {}) {
    this.state((s) => {
      s.containers.push({ id: `c-${project}-${s.containers.length}`, name: `${project}-db-${s.containers.length}`, project, folder, running, started: "t1", volumes: [`${project}_data`] });
      if (!s.networks.some((n) => n.project === project)) {
        s.networks.push({ id: `n-${project}`, name: `${project}_default`, project });
        s.volumes.push({ name: `${project}_data`, created: "t1", project });
      }
    });
  }
  cli(...args) {
    return new Promise((done) => {
      execFile(process.execPath, [CLI, ...args], { cwd: this.root, env: this.env }, (e, stdout, stderr) => done({ code: e ? e.code : 0, stdout, stderr }));
    });
  }
  async report(kind, name) {
    this.file = join(this.root, "report.json");
    const r = await this.cli("report", kind, name, "--save", this.file, "--json");
    return { ...JSON.parse(r.stdout), code: r.code };
  }
  async run(...yes) {
    const r = await this.cli("run", this.file, "--json", ...yes.flatMap((y) => ["--yes", y]));
    return { ...JSON.parse(r.stdout), code: r.code };
  }
  log(tool) {
    const f = join(this.root, `${tool}.log`);
    return existsSync(f) ? readFileSync(f, "utf8").split("\n").filter(Boolean) : [];
  }
  branches() {
    return this.git(this.repo, "for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n");
  }
  /** Ends the test, which also fails if any command that can lose work was ever used. */
  end() {
    const git = this.log("git")
      .map((l) => l.replace(/^-C \S+ /, ""))
      .filter((l) => /--force|^(worktree remove|push|branch) .*-[fD]( |$)|^(update-ref|reset|clean|gc)|^stash (drop|pop|clear)|^tag -d/.test(l));
    const docker = this.log("docker").filter((l) => /prune|--force|(^| )-f( |$)|(^| )rm -/.test(l));
    for (const p of this.procs) p.kill("SIGKILL");
    rmSync(this.root, { recursive: true, force: true });
    assert.deepEqual([...git, ...docker], []);
  }
}

/** id → verdict, or the whole item with `item(r, id)`. */
export const item = (r, id) => r.items.find((i) => i.id === id);
export const ids = (list) => list.map((i) => i.id);
export const why = (r, id) => r.kept.find((k) => k.id === id);
