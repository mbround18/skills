# agent-secrets

Give a coding agent the credentials it needs without pasting them into the
chat. The agent names the keys a project's `.env` file is missing; you get a
one-time page on `127.0.0.1` with a password field for each; the values go
from your browser straight into the file. The agent's output only ever says
`saved: DISCORD_CLIENT_SECRET` — never the value — so secrets stay out of
the conversation log, the model's context and the shell history.

If the file is one git would commit, the values are encrypted with
[sops](https://github.com/getsops/sops) using your repo's `.sops.yaml`, so
the encrypted file can live in the repo next to the code that reads it.

## Install

```sh
curl -fsSL https://raw.githubusercontent.com/mbround18/skills/main/install.sh | bash -s -- agent-secrets
```

This clones the repo into `~/.local/share/agent-skills` and links the skill
into `~/.claude/skills/agent-secrets`; run it again to update. From a
checkout of this repo, `node scripts/install.mjs agent-secrets` links your
working copy instead.

## Requirements

- Node.js 26+. No npm dependencies.
- For encrypted files: `sops` on `PATH`, a `.sops.yaml` creation rule
  covering the file, and (to add to an existing encrypted file) its private
  key, e.g. an age key in `SOPS_AGE_KEY_FILE`.

## Usage

The agent runs these; the page opens in your browser (or you open the
printed link), you paste the values and press Save.

```sh
# Which keys are set? Works on sops files without decrypting them.
node scripts/agent-secrets.mjs check --env .env --key API_TOKEN --key DB_PASSWORD

# Ask for whatever is missing. Prints "url: http://127.0.0.1:PORT/TOKEN".
node scripts/agent-secrets.mjs request --env .env \
  --key "API_TOKEN:Dashboard → Settings → API tokens" \
  --key DB_PASSWORD \
  --title "Staging credentials"

# Encrypted, committed secrets (the file isn't git-ignored and .sops.yaml covers it)
node scripts/agent-secrets.mjs request --env deploy/secrets/app.env --key API_TOKEN
```

| Option | Default | |
|---|---|---|
| `--env FILE` | `.env` | file to fill; created with mode 0600 |
| `--key NAME[:HINT]` | | key to ask for, repeatable; the hint shows under its field |
| `--store auto\|plain\|sops` | `auto` | sops when the file is encrypted or git would commit it, plaintext when git ignores it |
| `--overwrite` | | ask again for keys that already have a value |
| `--timeout SECONDS` | `900` | how long the page stays open |
| `--title`, `--note` | | text on the page |
| `--no-open` | | print the URL without opening a browser (or `AGENT_SECRETS_NO_OPEN=1`) |
| `--lan` | | serve on the LAN so a phone can open it (plain HTTP: trusted networks only) |
| `--port N` | free port | |

Exit codes: 0 done, 1 error (nothing written), 2 usage, 3 nobody answered,
4 `check` found missing keys.

## How it keeps values out of reach

- stdout and stderr only ever carry key names, paths and outcomes, on every
  path including errors; sops's own error text is redacted before it's shown.
- The page lives behind a 128-bit random token, accepts one valid answer and
  closes. It refuses requests whose `Host` or `Origin` isn't its own (so a
  web page can't reach it through DNS rebinding), cross-site posts, and posts
  without the page's own CSRF token. It sends `no-store` and a strict CSP. The
  form has no script; the saved page's closing countdown is the only one,
  allowed by a per-response nonce. Nothing typed is ever echoed back.
- The page works on a phone-sized screen, by keyboard and with a screen
  reader. Hints are tied to their fields, problems are announced, and the
  field at fault is marked. After saving it counts down "Saved — closing in
  3…2…1" (announced politely) and closes the tab. "Keep open" or Escape
  stops it, and if the browser won't let it close it says "Saved — you can
  close this tab".
- The browser is opened with the URL as an argument, never through a shell.
- The fields ask browsers and password managers not to autofill, since a
  silently filled saved password is the easiest way to store the wrong value.
- Plaintext files are replaced atomically through an exclusive-create temp
  file with mode 0600. In sops mode the plaintext only passes through pipes.
- A plaintext write to a file git would commit is refused unless you ask for
  it (`--store plain --allow-unignored`), and so is encrypting over a tracked
  file that already holds plaintext values.
- sops problems (no rule, no key) are found before the page opens, so nobody
  types a value that can't be saved.

## Tests

```sh
pnpm --filter agent-secrets test
```

The sops tests run when `sops` and `age-keygen` are installed and are
skipped otherwise.
