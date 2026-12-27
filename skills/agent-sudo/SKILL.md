---
name: agent-sudo
description: Run one simple command that needs the person's password (sudo on this machine, or a tool that asks for a password itself, such as make or ansible) in a terminal window that shows the full command and waits for their y (the default is no). Use whenever a step fails with "a password is required" or "a terminal is required", needs root, or you're about to tell the person to run a sudo command themselves. The agent never sees the password; it gets back the exit code. No answer is never a yes.
---

# agent-sudo

Opens a terminal window that shows one command, why you need it, and where it runs. The person types `y`, then their password, in that window. You get one JSON line back.

## Steps

Paths are relative to this skill's directory.

1. **Try without root first.** Ask only when the task needs it and the person asked for that task.
2. **Say what's coming** in a short message: what the command does and that a window will open.
3. **Ask.** Everything after `--` is the program and its arguments, each separate:

   ```sh
   node scripts/agent-sudo.mjs --reason "nginx has a new config" -- systemctl reload nginx
   ```

   For a tool that runs as the person and asks for a password itself, add `--as-me`. For `make`, the window also lists the commands it would run:

   ```sh
   node scripts/agent-sudo.mjs --reason "upgrade the builder to 1.0" --as-me --cwd ~/infra -- make builder TARGET=builder
   ```

   Run it in the background: the wait plus the command can outlast a shell timeout. If it must be in the foreground, make the shell timeout longer than `--timeout`.

   **Going to another machine?** Test the connection before asking, with the
   same tool and the same options, minus the ones for sudo. It needs no sudo
   password, so a broken connection never costs the person a window:

   ```sh
   ansible web1 -i inventory/hosts.yml -m ping    # then ask for: ... --become --ask-become-pass
   ```

   **Restarting a machine?** The command waits for it to come back, which it may
   never do, so the window gives up after 5 minutes. A restart hidden inside a
   `make` target or playbook isn't recognised: pass `--run-limit 300` yourself.
   Don't set a limit on an upgrade, which must not be cut off halfway.

   If the connection test fails, sort that out first. On "Host key verification failed", see the
   rule below.

4. **Read the JSON line.**

   | Exit | `status` | Meaning |
   |---|---|---|
   | 0 | `ran` | it ran and succeeded |
   | 4 | `ran` | it ran and failed; see `exitCode` |
   | 3 | `declined`, `timeout` | not approved; nothing ran |
   | 5 | `interrupted` | it started, but the outcome is unknown (the window was closed, or the run limit was reached, which `error` says): check the state before anything else |
   | 2 | `refused` | not a simple command; `error` says why |
   | 1 | `error` | the window couldn't open; give the person the `command` to run themselves |

| Flag | |
|---|---|
| `--reason TEXT` | required, one line, at most 200 characters |
| `--as-me` | run as the person instead of root |
| `--cwd DIR` | folder to run in |
| `--share-output` | also return the output, as `output`; the window tells the person |
| `--timeout SECONDS` | how long to wait for the yes, default 570 |
| `--run-limit SECONDS` | give up on the command this long after the yes. Default 300 when the command itself names a restart (`reboot`, `shutdown`), otherwise none |
| `--plain` | leave out the time and machine shown before each output line. Use it for a command that draws on the screen, such as a progress display or menu |
| `--check` | test whether a request would be accepted, without opening a window |

## Rules

- **One command per window.** No pipes, `&&`, redirects or inline code. Need three steps? Ask three times, or ask whether the person would rather run them.
- **A refusal is the answer.** Don't reword a command, wrap it in a script or edit a Makefile to get past a check. Ask for the plain command, or tell the person what you need.
- **`declined` and `timeout` mean no.** Don't ask again unless the person says to.
- **Never handle the password.** Don't ask for it in chat, pipe it in, set up `NOPASSWD` or `SUDO_ASKPASS`, or type into the window by any means.
- **Never approve it yourself.** The yes must come from the person at the window.
- **Never get past a host key check.** Don't turn it off (`StrictHostKeyChecking`,
  `ANSIBLE_HOST_KEY_CHECKING`) or accept a key yourself, `ssh-keyscan` into
  `known_hosts` included: that check stops the person typing their password into
  the wrong machine. First see whether the tool uses an address while SSH trusts
  the name, or the reverse, and connect the way that's trusted. If neither is,
  show the person the key's fingerprint and let them decide.
- The reason must be honest and specific: "restart nginx to load the new config", not "needed for the task".
- Use `--share-output` only when you need the output, and never for a command that prints secrets.

To set a variable for `make`, pass it as an argument (`make builder TARGET=builder`) so that the window shows it.
