// Opens a terminal window running one command. The table follows
// launch-project's; it's copied because skills install standalone.
// Deliberately no tmux: any process of the same user can type into a tmux
// session, so an agent could answer its own question.

import { spawn } from "node:child_process";
import { accessSync, constants, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";

const quote = (s) => `'${s.replace(/'/g, `'\\''`)}'`;

export const TERMINALS = [
  { bin: "cosmic-term", shellOnly: true, args: () => [] }, // has no "run this" flag: it runs $SHELL
  { bin: "kitty", args: (cmd) => cmd },
  { bin: "alacritty", args: (cmd) => ["-e", ...cmd] },
  { bin: "konsole", args: (cmd) => ["-e", ...cmd] },
  { bin: "gnome-terminal", args: (cmd) => ["--", ...cmd] },
  { bin: "xterm", args: (cmd) => ["-e", ...cmd] },
];

function which(bin, path) {
  return path.split(delimiter).some((d) => {
    try {
      accessSync(join(d, bin), constants.X_OK);
      return Boolean(d);
    } catch {
      return false;
    }
  });
}

/** Works out how to open `cmd` in a window, or undefined when there's no desktop or terminal. */
export function plan(cmd, dir, env = process.env, has = (bin) => which(bin, env.PATH ?? "")) {
  if (!env.DISPLAY && !env.WAYLAND_DISPLAY) return undefined;
  const terminal = TERMINALS.find((t) => has(t.bin));
  if (!terminal) return undefined;
  if (!terminal.shellOnly) return { bin: terminal.bin, args: terminal.args(cmd), env };
  const wrapper = join(dir, "run.sh");
  writeFileSync(wrapper, `#!/bin/sh\nexport SHELL=${quote(env.SHELL ?? "/bin/sh")}\nexec ${cmd.map(quote).join(" ")}\n`, { mode: 0o700 });
  return { bin: terminal.bin, args: terminal.args(cmd), env: { ...env, SHELL: wrapper } };
}

export function openWindow(cmd, dir) {
  const p = plan(cmd, dir);
  if (!p) return undefined;
  const child = spawn(p.bin, p.args, { detached: true, stdio: "ignore", env: p.env });
  child.on("error", () => {}); // the caller notices that no window reported in
  child.unref();
  return p.bin;
}
