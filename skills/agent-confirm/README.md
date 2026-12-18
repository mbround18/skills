# agent-confirm

Let a coding agent ask you before it does something that matters. It asks on
a page in your own browser instead of in the chat. The agent runs one command.
A small page opens on `127.0.0.1` with the question, some context and big
buttons: Accept or Reject, or whatever choices it needs. Your answer goes
straight back to the agent as JSON, and the page closes.

It's for the moments where the yes has to be yours: deleting data, pushing,
publishing, deploying, spending money. It also covers choices only you can make.
If you don't answer, the agent gets an explicit "no answer" with a non-zero exit.
Silence is never consent.

## Install

```sh
curl -fsSL https://raw.githubusercontent.com/mbround18/skills/main/install.sh | bash -s -- agent-confirm
```

This clones the repo into `~/.local/share/agent-skills` and links the skill
into `~/.claude/skills/agent-confirm`; run it again to update. From a
checkout of this repo, `node scripts/install.mjs agent-confirm` links your
working copy instead.

## Requirements

- Node.js 26+. No npm dependencies.
- A desktop browser to open the page in (`xdg-open`, `open` or the Windows
  default). Without one, the URL is printed so you can open it yourself.

## Usage

The agent runs these; you just answer.

```sh
# Accept / Reject
node scripts/agent-confirm.mjs --title "Delete the stale preview databases?" \
  --description "preview_412, preview_418 and preview_431. **Can't be undone.**"

# A choice, one option recommended, plus a typed answer
node scripts/agent-confirm.mjs --title "How should I land this branch?" \
  --options-json '[{"label":"Squash merge","recommended":true},{"label":"Rebase"},{"label":"Leave it open"}]' \
  --other

# Pick several
node scripts/agent-confirm.mjs --title "Which of these can I remove?" \
  --option "old-logs/" --option "tmp/" --option "build-cache/" --multi
```

What comes back on stdout:

```json
{"answer":"Squash merge","choices":["Squash merge"],"other":null}
{"answer":null,"reason":"timeout"}
```

| Option | Default | |
|---|---|---|
| `--title TEXT` | | the question (required) |
| `--description TEXT` / `--description-file F` | | context, as safe Markdown; `--plain` for plain text |
| `--option LABEL` | Accept, Reject | an option, repeatable |
| `--options-json JSON` | | options with `label`, `description`, `recommended` |
| `--multi` | | allow several choices |
| `--other` | | add "Something else" with a text box |
| `--timeout SECONDS` | `600` | how long to wait |
| `--no-open` | | print the URL without opening a browser |
| `--notify` | | also send a desktop notification (`notify-send`) |
| `--port N` | free port | |

Exit codes: 0 answered, 1 error, 2 usage, 3 no answer (timed out,
dismissed or interrupted).

## The page

- It works on a phone-sized screen as well as a desktop one. The whole card of
  each option can be tapped, and it follows dark mode.
- Native radio buttons and checkboxes in a labelled fieldset, so it works by
  keyboard and with screen readers; problems are announced.
- The recommended option carries a badge but is never preselected.
- "Dismiss without answering" tells the agent you declined to answer.
- After you send, it shows what you answered and counts down "Sent —
  closing in 3…2…1" (announced politely to screen readers), then closes the
  tab. "Keep open" or Escape stops it. If the browser won't let the page
  close itself, which is common for a tab opened from the command line, it
  says "Sent — you can close this tab" instead. The countdown is the only
  script, on the end page alone, allowed by a per-response CSP nonce.

## Security

- The page binds to `127.0.0.1` only. It lives behind a random 128-bit token
  and takes one answer.
- It refuses requests whose `Host` isn't its own, which blocks DNS rebinding.
  It also refuses cross-origin and cross-site posts, and any post without the
  page's own CSRF token. A web page you happen to have open can't answer for
  you.
- The title, description and options are escaped. The description's Markdown
  produces only a fixed set of tags, and links must be http(s), so a question
  can't inject HTML. The question page has no script; the end page's
  countdown is the only one, allowed by a per-response nonce in a strict CSP.
- The browser is opened with the URL as an argument, never through a shell.

## Tests

```sh
pnpm --filter agent-confirm test
```

They run real HTTP against the page server on 127.0.0.1 and the CLI end to
end.
