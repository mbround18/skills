// The web form: one page behind a random token that accepts one valid
// answer, then closes. Posts must carry the page's own CSRF token. The
// form has no script; the saved page carries one nonce'd script, the
// closing countdown, and never any value. Values go from the form to the caller and nowhere
// else: never into a response, a log or the URL. No script on the page.

import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";

import { Secret, ValueError, checkValue } from "./envfile.mjs";

const MAX_BODY = 64 * 1024;
// Not a valid key name (it has hyphens), so it can never shadow a key.
export const CSRF_FIELD = "agent-secrets-csrf";

export class PromptError extends Error {
  name = "PromptError";
  constructor(message, { timedOut = false } = {}) {
    super(message);
    this.timedOut = timedOut;
  }
}

// Shares agent-confirm's look: phone-sized first, large targets, visible
// focus, dark mode. Kept as a copy so each skill installs on its own.
const STYLE = `
:root{color-scheme:light dark;--bg:#fafaf7;--card:#fff;--fg:#1c1c1e;--muted:#5f5f66;--line:#c9c9cf;--accent:#3346b0;--ok:#1f6f3a;--err:#b3261e;--focus:#e8a100}
@media (prefers-color-scheme:dark){:root{--bg:#18181a;--card:#222226;--fg:#ececef;--muted:#a6a6ae;--line:#4a4a52;--accent:#9aa8ff;--ok:#7fd69b;--err:#f2b8b5;--focus:#ffc94d}}
*{box-sizing:border-box}
body{font:17px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif;margin:0;background:var(--bg);color:var(--fg)}
main{max-width:38rem;margin:0 auto;padding:1.5rem 1rem 3rem}
h1{font-size:1.6rem;line-height:1.25;margin:.2rem 0 1rem}
.eyebrow{margin:0;color:var(--muted);font-size:.9rem}
.note{margin:0 0 1rem;padding:.7rem 1rem;border-left:4px solid var(--accent);background:var(--card);border-radius:0 10px 10px 0;overflow-wrap:anywhere}
.field{margin:1.1rem 0}
label{display:block;font-weight:650;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;overflow-wrap:anywhere}
.hint{display:block;color:var(--muted);font-size:.95rem}
input{display:block;width:100%;min-height:3rem;margin-top:.35rem;padding:.7rem;font:inherit;border:2px solid var(--line);border-radius:10px;background:var(--card);color:inherit}
input:focus-visible{outline:3px solid var(--focus);outline-offset:2px;border-color:var(--accent)}
input[aria-invalid=true]{border-color:var(--err)}
.actions{margin-top:1.5rem}
button{width:100%;min-height:3rem;padding:.7rem 1.4rem;font:inherit;font-weight:650;border:0;border-radius:10px;background:var(--accent);color:var(--bg);cursor:pointer}
button:focus-visible{outline:3px solid var(--focus);outline-offset:2px}
.problems{padding:.8rem 1rem;border:2px solid var(--err);border-radius:10px;color:var(--err)}
.problems:focus{outline:3px solid var(--focus)}
.problems ul{margin:.3rem 0 0;padding-left:1.2rem}
.done{font-size:1.1rem;font-weight:600}
#keep{margin:.2rem 0 1rem;width:auto;border:2px solid var(--line);background:transparent;color:var(--fg)}
.muted{color:var(--muted);font-size:.9rem}
code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.92em;overflow-wrap:anywhere}
.keys{list-style:none;padding:0;margin:0 0 .8rem}
.keys li{margin:.25rem 0}
.keys strong{color:var(--ok)}
`.replace(/\n/g, "");

export function esc(s) {
  return String(s)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function shell(title, body) {
  return (
    '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    `<meta name="robots" content="noindex"><title>${esc(title)}</title><style>${STYLE}</style></head>` +
    `<body><main>${body}</main></body></html>`
  );
}

function where(text) {
  return text.sops
    ? `Encrypted with sops into <code>${esc(text.target)}</code>; only its .sops.yaml recipients can read it.`
    : `Saved to <code>${esc(text.target)}</code>, readable only by its owner.`;
}

function minutes(ms) {
  const m = Math.max(1, Math.round(ms / 60000));
  return m === 1 ? "a minute" : m < 120 ? `${m} minutes` : `${Math.round(m / 60)} hours`;
}

/**
 * The form. `problems` name keys only and `invalid` lists the keys they
 * are about; nothing typed is ever echoed back.
 */
export function formPage(text, keys, { problems = [], invalid = [], csrf = "", timeoutMs = null } = {}) {
  const title = text.title || "Secrets needed";
  const bad = new Set(invalid);
  let body = '<p class="eyebrow">Your agent needs these values</p>';
  body += `<h1>${esc(title)}</h1>`;
  if (problems.length > 0) {
    body += '<div class="problems" role="alert" tabindex="-1" autofocus><strong>Nothing was saved.</strong> Please enter every value again:<ul>';
    for (const p of problems) body += `<li>${esc(p)}</li>`;
    body += "</ul></div>";
  }
  if (text.note) body += `<p class="note">${esc(text.note)}</p>`;
  body += '<form method="post" autocomplete="off">';
  body += `<input type="hidden" name="${CSRF_FIELD}" value="${esc(csrf)}">`;
  keys.forEach((spec, i) => {
    const name = esc(spec.name);
    const hintId = `h${i}`;
    body += `<div class="field"><label for="${name}">${name}</label>`;
    if (spec.hint) body += `<span class="hint" id="${hintId}">${esc(spec.hint)}</span>`;
    // new-password (not off, which browsers ignore on password fields)
    // keeps saved logins from being filled in; the data-* attributes ask
    // 1Password, LastPass, Bitwarden and Dashlane to stay out as well.
    body +=
      `<input id="${name}" name="${name}" type="password" required spellcheck="false" ` +
      'autocapitalize="off" autocorrect="off" autocomplete="new-password" ' +
      'data-1p-ignore data-lpignore="true" data-bwignore data-form-type="other"' +
      (spec.hint ? ` aria-describedby="${hintId}"` : "") +
      (bad.has(spec.name) ? ' aria-invalid="true"' : "") +
      "></div>";
  });
  body += `<div class="actions"><button>Save ${keys.length === 1 ? "it" : `all ${keys.length}`}</button></div></form>`;
  body += '<p class="muted">Paste each value in, and check that nothing was filled in for you.</p>';
  body += `<p class="muted">${where(text)}</p>`;
  body += `<p class="muted">This page takes one answer, then closes${timeoutMs ? `. It stays open for ${minutes(timeoutMs)}` : ""}. Values go straight into the file; your agent only learns which keys were saved.</p>`;
  return shell(title, body);
}

/**
 * The end state's countdown: "Saved — closing in 3…2…1" in a polite live
 * region, then window.close(). Browsers only let a script close a tab it
 * opened, so if the tab is still there shortly after, the text falls back
 * to "you can close this tab" and never looks stuck. "Keep open" (focused,
 * so Enter or Space stops it) and Escape cancel. Text only: nothing moves,
 * so prefers-reduced-motion has nothing to turn off. Without script, the
 * page simply reads "Saved — you can close this tab".
 */
export function closingScript(nonce, done = "Saved") {
  const fallback = JSON.stringify(`${done} — you can close this tab`);
  const kept = JSON.stringify(`${done} — kept open. You can close this tab when you're ready.`);
  const counting = JSON.stringify(`${done} — closing in `);
  return (
    `<script nonce="${esc(nonce)}">(()=>{` +
    `const m=document.getElementById("closing"),k=document.getElementById("keep");if(!m||!k)return;` +
    `let n=3,t=null;` +
    `const off=()=>{clearInterval(t);t=null;k.hidden=true;document.removeEventListener("keydown",key)};` +
    `const keep=()=>{off();m.textContent=${kept}};` +
    `const key=(e)=>{if(e.key==="Escape")keep()};` +
    `const tick=()=>{if(n>0){m.textContent=${counting}+n+"…";n--;return}` +
    `off();window.close();setTimeout(()=>{if(!window.closed)m.textContent=${fallback}},400)};` +
    `k.hidden=false;k.addEventListener("click",keep);document.addEventListener("keydown",key);` +
    `tick();t=setInterval(tick,1000);k.focus()` +
    `})()</script>`
  );
}

/** The live line and the Keep open button the countdown drives. */
export function closingMarkup(done = "Saved") {
  return (
    `<p class="done" id="closing" role="status" aria-live="polite">${esc(done)} — you can close this tab</p>` +
    '<button type="button" class="secondary" id="keep" hidden>Keep open</button>'
  );
}

export function savedPage(text, keys = [], nonce = null) {
  const names = keys.map((k) => `<li><strong aria-hidden="true">✓</strong> <code>${esc(k.name)}</code></li>`).join("");
  return shell(
    "Saved",
    `<h1>Saved</h1>${closingMarkup("Saved")}` +
      `${names ? `<ul class="keys">${names}</ul>` : ""}<p>${where(text)}</p><p class="muted">This page is closed now. Your agent was told which keys were saved, never their values.</p>${nonce ? closingScript(nonce, "Saved") : ""}`,
  );
}

const closedPage = () => shell("Closed", "<h1>Already used</h1><p>This page took its one answer and is closed. Ask your agent for a new one if you need to change a value.</p>");
const notFoundPage = () => shell("Not found", "<h1>Not found</h1><p>Check the link, or ask your agent for a new page.</p>");
// A save the server would not accept. Says so, instead of "Not found", so a
// refusal is never mistaken for a wrong link. Nothing was saved.
const refusedPage = (why) => shell("Not saved", `<h1>Not saved</h1><p>${esc(why)} Nothing was saved; ask your agent for a new page.</p>`);

const HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  // Not no-referrer: under that policy a form POST carries `Origin: null`
  // (Fetch spec), which the origin check below has to refuse, so the page
  // could never be submitted. same-origin sends the referrer only back to
  // this server, never to another site.
  "Referrer-Policy": "same-origin",
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
};

/** Headers for an end page: the same CSP, plus one script by its nonce. */
export function endHeaders(nonce) {
  return {
    "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
  };
}

function send(res, status, html, extra = {}) {
  res.writeHead(status, { ...HEADERS, ...extra });
  res.end(html);
}

/** 128 random bits as hex. */
export function newToken() {
  return randomBytes(16).toString("hex");
}

/** Compares in time that doesn't depend on where the strings differ. */
export function same(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error("too large"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/**
 * Validates one submission. Returns { values } (a Map of name → Secret) or
 * { problems, invalid } naming keys only.
 */
export function validate(keys, form, { quoted = true } = {}) {
  const values = new Map();
  const problems = [];
  const invalid = [];
  for (const spec of keys) {
    const value = (form.get(spec.name) ?? "").trim();
    try {
      checkValue(value, { quoted });
      values.set(spec.name, new Secret(value));
    } catch (e) {
      if (!(e instanceof ValueError)) throw e;
      problems.push(`${spec.name}: ${e.message}`);
      invalid.push(spec.name);
    }
  }
  return problems.length > 0 ? { problems, invalid } : { values };
}

/**
 * Serves the form until one valid answer or `timeoutMs`, then closes.
 * Resolves with a Map of key name → Secret.
 *
 * - `host`: interface to bind ("127.0.0.1", or "0.0.0.0" for --lan).
 * - `urlHost`: the host the URL names; requests for any other Host header
 *   are refused, which stops DNS-rebinding pages from reading the form.
 * - `announce(url)`: called once the port is known.
 * - `text`: { title, note, target, sops }.
 */
export function serve({ host = "127.0.0.1", port = 0, urlHost = "127.0.0.1", keys, text, timeoutMs, announce }) {
  const token = newToken();
  const csrf = newToken();
  const path = `/${token}`;
  const page = (extra = {}) => formPage(text, keys, { csrf, timeoutMs, ...extra });
  let open = true;
  let settle;
  const result = new Promise((resolve, reject) => {
    settle = { resolve, reject };
  });

  const server = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) send(res, 500, refusedPage("Something went wrong on this machine."), { Connection: "close" });
      else res.destroy();
    });
  });

  async function handle(req, res) {
    const actual = server.address().port;
    const allowed = new Set([`${urlHost}:${actual}`]);
    if (urlHost === "127.0.0.1") allowed.add(`localhost:${actual}`);
    if (!allowed.has(req.headers.host ?? "")) return send(res, 421, refusedPage("This page was opened through an unexpected host name."));

    const url = new URL(req.url ?? "/", "http://x");
    if (!same(url.pathname, path)) return send(res, 404, notFoundPage());

    if (req.method === "GET" || req.method === "HEAD") {
      if (!open) return send(res, 410, closedPage());
      return send(res, 200, page());
    }
    if (req.method !== "POST") return send(res, 405, notFoundPage(), { Allow: "GET, POST" });

    const origin = req.headers.origin;
    if (origin !== undefined && !(origin.startsWith("http://") && allowed.has(origin.slice(7)))) {
      return send(res, 403, refusedPage("The browser sent the form from another origin."));
    }
    const site = req.headers["sec-fetch-site"];
    if (site !== undefined && site !== "same-origin" && site !== "none") {
      return send(res, 403, refusedPage("The browser sent the form from another site."));
    }
    if (!(req.headers["content-type"] ?? "").startsWith("application/x-www-form-urlencoded")) {
      return send(res, 415, refusedPage("The form arrived in an unexpected format."));
    }
    let body;
    try {
      body = await readBody(req);
    } catch (e) {
      const why = e.status === 413 ? "The form was larger than any secret should be (64 KiB)." : "The form didn't arrive whole.";
      return send(res, e.status ?? 400, refusedPage(why), { Connection: "close" });
    }
    if (!open) return send(res, 410, closedPage());
    const form = new URLSearchParams(body);
    if (!same(form.get(CSRF_FIELD) ?? "", csrf)) return send(res, 403, refusedPage("The form didn't come from this page."));
    const checked = validate(keys, form, { quoted: !text.sops });
    if (checked.problems) return send(res, 400, page({ problems: checked.problems, invalid: checked.invalid }));

    open = false;
    // "close" also fires when the browser hangs up before the page arrives:
    // the values were received either way.
    res.on("close", () => finish(() => settle.resolve(checked.values)));
    const nonce = newToken();
    send(res, 200, savedPage(text, keys, nonce), { Connection: "close", ...endHeaders(nonce) });
  }

  let timer;
  let done = false;
  function finish(then) {
    if (done) return;
    done = true;
    open = false;
    clearTimeout(timer);
    server.close();
    server.closeAllConnections();
    then();
  }

  server.on("error", (e) => finish(() => settle.reject(new PromptError(`listening on ${host}:${port}: ${e.message}`))));
  server.listen(port, host, () => {
    timer = setTimeout(
      () => finish(() => settle.reject(new PromptError("nobody answered before the time ran out", { timedOut: true }))),
      timeoutMs,
    );
    announce(`http://${urlHost}:${server.address().port}${path}`);
  });

  return { result, close: () => finish(() => settle.reject(new PromptError("the form was closed"))) };
}
