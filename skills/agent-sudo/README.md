# agent-sudo

Let a coding agent ask for the one command that needs your password. A
terminal window opens and shows the exact command, the folder, the machine and
the agent's reason. Type `y`, then your password, in that window. Enter or
anything else cancels. The agent never sees the password; it only learns how the command
ended.

```
  An agent wants to run a command as ROOT.

  Its reason:  nginx has a new config
  Machine:     workstation
  Folder:      /home/me/site
  Output:      stays in this window; the agent only gets the exit code

  Command:

    /usr/bin/sudo -k -- /usr/bin/systemctl reload nginx

  Run it? [y/N]
```

## Install

```sh
curl -fsSL https://raw.githubusercontent.com/mbround18/skills/main/install.sh | bash -s -- agent-sudo
```

From a checkout of this repo, `node scripts/install.mjs agent-sudo` links your
working copy instead.

## Requirements

- Linux with a desktop, `sudo` and Node.js 26+. No npm dependencies.
- One of cosmic-term, kitty, alacritty, konsole, gnome-terminal or xterm.

## Usage

The agent runs these; you just answer.

```sh
# As root
node scripts/agent-sudo.mjs --reason "nginx has a new config" -- systemctl reload nginx

# As you, for a tool that asks for a password itself
node scripts/agent-sudo.mjs --reason "upgrade the builder" --as-me -- make builder
```

For a tool that works on another machine, such as Ansible, the agent is told to
test the connection first, so you're only asked once it can get there. It never
accepts an unknown host key for you.

A command that restarts a machine is given 5 minutes, since it would otherwise
wait forever for one that doesn't come back. The window shows the limit, tells
the agent when it's reached, and closes itself. `--run-limit SECONDS` sets
another limit or adds one to any command.

Each line of output starts with the time and the machine it's about
(`12:34:56 web1: Unpacking openssl ...`), with a colour per machine. The name
comes from the command (`ssh web1`, `ansible web1`, `make TARGET=web1`), or is
this machine's. `NO_COLOR` turns the colours off. A local `sudo` or Ansible
password prompt goes straight to the terminal, so it has no prefix. `--plain`
leaves the output alone, for a command that draws on the screen.

For `make`, the window also lists what it would run. That list comes from
`make -n`, which can itself run small parts of a Makefile (`$(shell ...)` and
lines starting with `+`) before you approve. They run as you, without root.

## What it refuses

- Pipes, `&&`, redirects and inline code (`bash -c`, `python -c`).
- As root: shells, interpreters, editors, wrappers such as `env` and `xargs`,
  and tools that run other commands, such as `make` and `npm`.
- As root: any program your own account can edit, because it could change after
  you read it. Files named in the arguments that you can edit are pointed out.
- Hidden characters, and commands too long to check by eye.

## Security

**What it does**

- Your password goes straight to `sudo` (or the tool that asked) in the window.
- `sudo -k` ignores any remembered password and doesn't remember the new one.
- The window runs the same copy of the command that it showed you.
- When the agent stops waiting, the window can no longer approve anything.
- It doesn't use tmux, where another program could type the answer for you.

**What it can't do**

- Stop malware running as you. That could fake this window, or read what you
  type. The skill guards against mistakes and surprises, not a compromised
  account.
- Tell you whether a command is wise. The refusal list catches common traps, not
  every program that can run others as root. Read the command.
- Look inside scripts or playbooks started with `--as-me`.
- Ask for a password where your `sudo` setup doesn't need one. Then your `y`
  is the only step.

## Tests

```sh
pnpm --filter agent-sudo test
```

They run the real window in a pseudo-terminal, using `script` from util-linux.
The test that uses root runs only where `sudo` needs no password, as in CI.
