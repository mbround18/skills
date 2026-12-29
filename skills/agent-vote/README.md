# agent-vote

Vote on what your coding agent made. The agent hands over pictures, videos or
site mockups; a gallery opens in your own browser; you give each one a thumbs
up or down, add a note where you have something to say, and press Send. Your
votes go straight back to the agent as JSON.

It's for the judgements only your eye can make: which generated pictures match
the character sheet, which take is best, which landing page to build. Nothing
is sent until you press Send. What you didn't vote on is reported as "not
voted", never as a no, and closing the page is never a yes.

## Install

```sh
curl -fsSL https://raw.githubusercontent.com/mbround18/skills/main/install.sh | bash -s -- agent-vote
```

This clones the repo into `~/.local/share/agent-skills` and links the skill
into `~/.claude/skills/agent-vote`; run it again to update. From a checkout of
this repo, `node scripts/install.mjs agent-vote` links your working copy
instead.

## Requirements

- Node.js 26+. No npm dependencies.
- A desktop browser. Without one, the URL is printed so you can open it
  yourself on the same machine.

## Usage

The agent runs these; you just vote.

```sh
# A few pictures beside a reference, and a question at the end
node scripts/agent-vote.mjs --title "Which logo drafts work?" \
  --reference current-logo.png --question "Good enough to go on?" a.png b.png c.png

# A built site, a dev server and a clip
node scripts/agent-vote.mjs --title "Home page ideas" dist/ http://localhost:5173/ intro.webm

# Groups, each with its own reference
node scripts/agent-vote.mjs --gallery gallery.json --timeout 3600
```

```json
{
  "title": "Do these look like the characters?",
  "groups": [
    { "id": "mira", "title": "Mira", "reference": ["mira-sheet.png"], "items": ["mira-1.png", "mira-2.png"] }
  ],
  "question": "Good enough to go on?"
}
```

What comes back on stdout (one line; wrapped here):

```json
{"votes":[{"id":"mira-1.png","group":"mira","vote":"up","note":null},
          {"id":"mira-2.png","group":"mira","vote":null,"note":"Not sure about the coat"}],
 "counts":{"up":1,"down":0,"unvoted":1},
 "overall":{"question":"Good enough to go on?","answer":"Yes","note":null}}
```

Exit codes: 0 answered, 1 error, 2 usage, 3 no answer (timed out, dismissed or
interrupted). [SKILL.md](SKILL.md) lists every option and gallery field.

## The page

- **Images, videos and mockups.** Videos play and seek. Mockups are live, at
  desktop and phone width; a site that refuses to be framed is shown as a
  screenshot or a link.
- **References** stay beside the candidates on a wide screen. In the large view
  you can look at both together, or swap between them on a narrow one.
- **Change your mind.** Press a thumb again to clear it, or use Undo. A reload
  keeps your votes and notes.
- **Keyboard:** arrows to move, `U` up, `D` down, `N` note, `Enter` large view,
  `Z` undo.
- It fits a phone-sized window and follows dark mode.

## Security

- The page binds to `127.0.0.1` only, behind a random 128-bit token, and takes
  one submission. It refuses foreign `Host` headers (DNS rebinding),
  cross-origin and cross-site posts, and posts without the page's own CSRF
  token.
- Only the files the agent listed are served, under numbers rather than paths.
  A file swapped for a link after the page opened is refused. In a mockup
  folder, dotfiles, `node_modules` and links that lead outside are left out.
- Titles, captions and notes are only ever text. The page runs under a strict
  CSP with a per-response nonce.
- Mockups are treated as hostile. They're framed in a sandbox, and each local
  one gets a random origin of its own, on another port. Its scripts can't read
  the gallery or its address, vote, submit, open windows or navigate the page
  away. They can use the network, as any web page can.
- Local mockups use `*.localhost` addresses. Chrome, Edge and Firefox resolve
  those by themselves; some Safari versions may not, and need screenshots.

## Tests

```sh
pnpm --filter agent-vote test
```

They run real HTTP against the page server, the CLI end to end, and the page in
headless Chrome or Chromium: voting, undo, reload, the keyboard, video seeking
and a hostile mockup. Without a browser those are skipped; `CHROME_BIN` points
at one.
