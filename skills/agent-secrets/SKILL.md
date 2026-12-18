---
name: agent-secrets
description: Get secret values (API keys, client secrets, tokens, passwords) into a project's .env file without them ever passing through the agent. Use whenever a task needs a credential that isn't set yet, the user offers to paste one, or you're about to ask the user for a key, token or password. The person types values into a one-time local web page; the agent only learns which keys were saved. Files git would commit are written sops-encrypted, so secrets can live in the repo.
---

# agent-secrets

`agent-secrets` asks the person for values on a one-time web page and writes them straight into the env file. You never see a value: the script prints key names and outcomes only.

A file git ignores is written in plaintext (mode 0600). A file git would commit, or one that is already sops-encrypted, is written **sops-encrypted** using the repo's `.sops.yaml`, so the secret can be committed.

## The rule

**A secret value must never reach you.** That means:

- Never ask for a secret in chat. If the person pastes one anyway, don't repeat it, tell them it's now in the conversation log and suggest rotating it, then run `request --overwrite` for that key.
- Never read the env file's values: no `cat`, `grep`, `sed`, `source`, `printenv`, `env`, `docker compose config`, `sops decrypt` or anything else that prints them. Use `check` to learn which keys are set; it works on encrypted files without decrypting them.
- Never put a value in a command line, a file you write, a commit, or a log.
- Programs that need the values read the env file themselves at runtime (for sops files: `sops exec-env`, or the deploy tool's own decryption).

## Steps

Paths below are relative to this skill's directory; `--env` is relative to your working directory.

1. **See what's missing** (optional; `request` skips present keys anyway):

   ```sh
   node scripts/agent-secrets.mjs check --env .env --key DISCORD_CLIENT_ID --key DISCORD_CLIENT_SECRET
   ```

   Prints `present: KEY` or `missing: KEY`; exits 4 if any are missing.

2. **Ask for them.** Run this in the background, because it waits for the person:

   ```sh
   node scripts/agent-secrets.mjs request --env .env \
     --key "DISCORD_CLIENT_ID:Developer Portal → OAuth2 → Client ID" \
     --key "DISCORD_CLIENT_SECRET:OAuth2 → Reset Secret" \
     --title "Discord sign-in" --note "Add the redirect URL before copying the secret."
   ```

   - The page opens in the person's browser. The first stdout line is `url: http://127.0.0.1:PORT/TOKEN`. Give that URL to the person too, in case the browser didn't open or they're on another screen, and say which keys it asks for and where to find them.
   - A hint after `:` shows under the field. Use it to say where the value comes from.
   - `--overwrite` asks for keys that already have a value (to rotate one, or when the person says they entered the wrong one).
   - `--lan` lets the person open the page on their phone on the same network. It serves plain HTTP, so use it only if they ask.
   - `--timeout SECONDS` (default 900).
   - `--no-open` only prints the URL (also `AGENT_SECRETS_NO_OPEN=1`), for a machine without a desktop browser.
   - `--store auto|plain|sops` (default `auto`): see below.

3. **Read the result** when the command exits:

   | Exit | Meaning | Stdout |
   |---|---|---|
   | 0 | Written, or nothing was missing | `present: KEY`, `saved: KEY` |
   | 1 | Error (stderr says what; nothing was written) | |
   | 2 | Usage error (bad flag or key name) | |
   | 3 | Nobody answered in time; nothing was written | `url: …` |
   | 4 | `check` only: some keys missing | `missing: KEY` |

   Report back by key name only: "Saved DISCORD_CLIENT_ID and DISCORD_CLIENT_SECRET to .env."

## Plaintext or sops

`--store auto` decides from the file and git:

| The file | Written as |
|---|---|
| git-ignored, or outside any repo | plaintext, mode 0600 |
| already sops-encrypted (has `sops_version`) | sops, even if ignored |
| git would commit it, and it's new or already encrypted | sops |
| git would commit it, and it holds plaintext values | refused: git-ignore it, or encrypt it first |

For sops, a `.sops.yaml` creation rule must match the file's path, and adding to an existing encrypted file needs its private key (`SOPS_AGE_KEY_FILE` or `~/.config/sops/age/keys.txt` for age). Both are checked **before** the page opens, so the person never types a value that can't be saved. If no rule matches, tell the person and either git-ignore the file or add a rule; don't work around it with `--store plain --allow-unignored` unless they ask for plaintext in git.

Plaintext only travels over pipes between this script and sops; it's never written to disk. The encrypted file keeps key names readable, as sops dotenv files do, and values are stored verbatim (no quoting).

Committing the encrypted file is a normal change: commit it like any other once the person wants it in the repo.

## Notes

- Requires Node.js 26+. sops mode also needs `sops` on PATH (`AGENT_SECRETS_SOPS` overrides the binary).
- The page takes one answer, then closes; if you need a new page, run `request` again. The fields ask browsers and password managers not to autofill, but tell the person to check anyway.
- The page refuses requests for any other Host (DNS rebinding), cross-origin or cross-site posts, posts without its own CSRF token, and bodies over 64 KiB.
- When it's saved, the page lists the keys it wrote, counts down "Saved — closing in 3…2…1" and closes the tab. "Keep open" or Escape stops it, and if the browser won't let it close, it says "Saved — you can close this tab". That countdown is the page's only script, allowed by a CSP nonce.
- Comments, ordering and other keys in the file are kept.
