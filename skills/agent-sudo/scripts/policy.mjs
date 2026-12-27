// What agent-sudo agrees to put in front of the person: one program and its
// arguments, short enough to read, with nothing hidden in it. These checks
// catch mistakes and unreadable requests. They are not a sandbox: the person
// reading the window is the control.

import { accessSync, constants, existsSync, realpathSync, statSync } from "node:fs";
import { basename, delimiter, dirname, isAbsolute, join, resolve } from "node:path";

export const MAX_COMMAND = 500;
export const MAX_REASON = 200;

// Root commands are looked up here, never on the caller's PATH, which often
// starts with folders the person's own account can write to.
export const ROOT_PATH = ["/usr/local/sbin", "/usr/local/bin", "/usr/sbin", "/usr/bin", "/sbin", "/bin"];
const SUDO_PATHS = ["/run/wrappers/bin/sudo", "/usr/bin/sudo", "/bin/sudo", "/usr/local/bin/sudo"];

const SHELL = /^(ba|da|z|k|c|tc|fi|a)?sh$/;
const INTERPRETER = /^(python|perl|ruby|node|nodejs|php|lua|deno|bun)[\d.]*$/;
const WRAPPER = /^(env|xargs|nohup|setsid|script|timeout|nice|ionice|stdbuf|watch|parallel|eval|exec|time|busybox|unshare|nsenter|chroot|tmux|screen|at|batch)$/;
const ELEVATOR = /^(sudo|sudoedit|su|doas|pkexec|runuser|run0)$/;
const EDITOR = /^(vi|vim|nvim|view|nano|emacs|ed|less|more|most|visudo|vipw)$/;
const RUNNER = /^(g?make|just|task|npm|pnpm|yarn|npx|cargo|ansible.*|uvx?)$/;
const OPERATOR = /^(&&?|\|\|?|;|\d?>>?(&\d)?|<<?<?)$/;

// A command that restarts a machine can wait forever for one that never comes back.
export const RESTART_LIMIT = 300;
const RESTART = /(^|[\s./_])(reboot|soft-reboot|kexec|shutdown)(\s|$)/;

/** Seconds the command may run once approved, or undefined for no limit. */
export const runLimit = (argv, asked) => asked ?? (RESTART.test(argv.join(" ")) ? RESTART_LIMIT : undefined);

// ssh options that take a value, so "-p 22 web1" isn't read as the host "22".
const SSH_VALUE = /^-[^BbcDEeFIiJLlmOopQRSWw]*[BbcDEeFIiJLlmOopQRSWw]$/;

/** The machine a command works on, as far as its arguments say, or undefined for this one. */
export function targetHost([program, ...args]) {
  const name = basename(program);
  if (name === "ssh") {
    const i = args.findIndex((a, n) => !a.startsWith("-") && !(n > 0 && SSH_VALUE.test(args[n - 1])));
    return args[i]?.replace(/^ssh:\/\//, "").replace(/^.*@/, "") || undefined;
  }
  if (/^g?make$/.test(name)) return args.find((a) => a.startsWith("TARGET="))?.slice(7) || undefined;
  if (!name.startsWith("ansible")) return undefined;
  const limit = args.findIndex((a) => /^(-l|--limit)$/.test(a));
  if (limit >= 0) return args[limit + 1];
  return args.find((a) => a.startsWith("--limit="))?.slice(8) ?? (name === "ansible" && !args[0]?.startsWith("-") ? args[0] : undefined);
}

export class Refused extends Error {
  name = "Refused";
}

/** Control, format (zero-width, bidi), private or odd-space characters: anything that can disguise text. */
const HIDDEN = /[\p{C}\p{Zl}\p{Zp}]|(?! )\p{Zs}/u;
const HIDDEN_ALL = new RegExp(HIDDEN.source, "gu");

/** Makes hidden characters visible, so text can't redraw or disguise the window. */
export function visible(text) {
  return text.replace(HIDDEN_ALL, (c) => `<U+${c.codePointAt(0).toString(16).toUpperCase().padStart(4, "0")}>`);
}

export function shQuote(s) {
  return /^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

export const display = (argv) => argv.map(shQuote).join(" ");

/** True if this account could change what `path` holds, directly or by swapping a parent folder. */
export function editableByMe(path, uid = process.getuid()) {
  const paths = new Set([resolve(path)]);
  try {
    paths.add(realpathSync(path));
  } catch {
    return true;
  }
  for (const start of paths) {
    for (let p = start; ; p = dirname(p)) {
      if (statSync(p).uid === uid) return true;
      try {
        accessSync(p, constants.W_OK);
        return true;
      } catch {
        /* not writable: good */
      }
      if (p === dirname(p)) break;
    }
  }
  return false;
}

function findProgram(name, cwd, dirs) {
  const candidates = name.includes("/") ? [isAbsolute(name) ? name : resolve(cwd, name)] : dirs.map((d) => join(d, name));
  return candidates.find((p) => {
    try {
      accessSync(p, constants.X_OK);
      return statSync(p).isFile();
    } catch {
      return false;
    }
  });
}

export function findSudo(paths = SUDO_PATHS) {
  const sudo = paths.find((p) => existsSync(p) && statSync(p).uid === 0);
  if (!sudo) throw new Refused("sudo isn't installed");
  return sudo;
}

/** Files named in the arguments that this account can edit: root would read whatever they hold by then. */
export function editableArgs(args, cwd) {
  return args
    .map((a) => resolve(cwd, a.replace(/^-{1,2}[\w-]+=/, "")))
    .filter((p, i, all) => all.indexOf(p) === i && existsSync(p) && editableByMe(p));
}

/**
 * Checks a request and returns the exact argv to run, or throws Refused.
 * `asMe` runs it as the person, for tools that ask for a password themselves.
 */
export function check({ command, reason, cwd, asMe = false, path = process.env.PATH ?? "" }) {
  if (!reason?.trim()) throw new Refused("--reason is required: say in one line why this is needed");
  if (HIDDEN.test(reason)) throw new Refused("--reason must be one line of plain text");
  if (reason.length > MAX_REASON) throw new Refused(`--reason is over ${MAX_REASON} characters`);
  if (!command?.length || !command[0]) throw new Refused("no command: put it after --, as in: -- systemctl restart nginx");
  if (HIDDEN.test(cwd)) throw new Refused("the folder's name has hidden characters in it");

  const [program, ...args] = command;
  for (const a of command) {
    if (HIDDEN.test(a)) throw new Refused(`hidden or control characters in ${visible(a)}`);
    if (OPERATOR.test(a)) throw new Refused(`"${a}" is shell syntax: give one program and its arguments, and ask once per command`);
  }
  if (display(command).length > MAX_COMMAND) throw new Refused(`the command is over ${MAX_COMMAND} characters, too long to check by eye`);

  const name = basename(program);
  if (ELEVATOR.test(name)) throw new Refused(asMe ? `leave out --as-me and ${name}: root commands go through sudo already` : `leave out ${name}: it's added for you`);

  const found = findProgram(program, cwd, asMe ? path.split(delimiter).filter(isAbsolute) : ROOT_PATH);
  if (!found && /\s/.test(program)) throw new Refused("give the program and each argument separately, not as one quoted string");
  if (!found) throw new Refused(`${program} wasn't found${asMe ? " on PATH" : ` in ${ROOT_PATH.join(":")}`}`);
  if (HIDDEN.test(found)) throw new Refused("the program's path has hidden characters in it");
  // A renamed or symlinked shell is still a shell. busybox is every applet's real name, so skip it there.
  const names = [name, basename(realpathSync(found))].filter((n, i) => i === 0 || n !== "busybox");
  const is = (re) => names.some((n) => re.test(n));

  if (WRAPPER.test(name)) throw new Refused(`${name} only wraps another command: ask for that command itself`);
  if (name === "find" && args.some((a) => /^-(exec|ok)(dir)?$/.test(a))) throw new Refused("find -exec hides a second command: ask for that command itself");

  if (asMe) {
    if (is(SHELL) && args.some((a) => /^-\w*c/.test(a))) throw new Refused("inline shell code isn't a simple command");
    if (is(INTERPRETER) && args.some((a) => /^(-\w*[cer]|--?(eval|print|command))/.test(a))) throw new Refused("inline code isn't a simple command");
    if (is(SHELL) && !args.length) throw new Refused("that opens an interactive shell, not one command");
    if (name === "ssh" && args.some((a) => /[;&|<>`$()]/.test(a))) throw new Refused("the remote command must be simple too: no shell syntax");
    return { argv: [found, ...args], notes: [] };
  }

  if (is(SHELL)) throw new Refused("a root shell can do anything: ask for the one command you need");
  if (is(INTERPRETER)) throw new Refused(`${name} would run code as root that the window can't show`);
  if (is(EDITOR)) throw new Refused(`${name} can open a root shell; write the file elsewhere and ask to install it with cp or install`);
  if (is(RUNNER)) throw new Refused(`${name} runs other commands: use --as-me if it asks for the password itself, or ask for the one command that needs root`);
  if (editableByMe(found)) throw new Refused(`${found} can be changed by your own account, so what's approved might not be what runs as root`);

  const files = editableArgs(args, cwd);
  return {
    argv: [findSudo(), "-k", "--", found, ...args],
    notes: files.map((f) => `uses ${visible(f)}, which your own account can edit`),
  };
}
