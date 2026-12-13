// The web form: one page behind a random token that accepts one valid
// answer, then closes. Values go from the form to the caller and nowhere
// else: never into a response, a log or the URL. No script on the page.

import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";

import { Secret, ValueError, checkValue } from "./envfile.mjs";

const MAX_BODY = 64 * 1024;

export class PromptError extends Error {
  name = "PromptError";
  constructor(message, { timedOut = false } = {}) {
    super(message);
    this.timedOut = timedOut;
  }
}

const STYLE =
  ":root{--bg:#fafaf7;--fg:#1f1f1f;--muted:#666;--line:#999;--accent:#3f51b5;--err:#b3261e}" +
  "@media (prefers-color-scheme:dark){:root{--bg:#1b1b1d;--fg:#eee;--muted:#aaa;--line:#666;--accent:#8c9eff;--err:#f2b8b5}}" +
  "body{font:16px/1.5 system-ui,sans-serif;max-width:34rem;margin:2rem auto;padding:0 1rem;background:var(--bg);color:var(--fg)}" +
  "label{display:block;margin-top:1.2rem;font-weight:600}" +
  "small{display:block;color:var(--muted)}" +
  "input{width:100%;box-sizing:border-box;margin-top:.3rem;padding:.6rem;font:inherit;border:1px solid var(--line);border-radius:6px;background:transparent;color:inherit}" +
  "button{margin-top:1.5rem;padding:.7rem 1.4rem;font:inherit;font-weight:600;border:0;border-radius:6px;background:var(--accent);color:var(--bg)}" +
  ".note{padding:.7rem 1rem;border-left:4px solid var(--accent)}" +
  ".err{color:var(--err);font-weight:600}" +
  ".muted{color:var(--muted);font-size:.9rem}" +
  "code{word-break:break-all}";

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
    `<body>${body}</body></html>`
  );
}

function where(text) {
  return text.sops
    ? `Encrypted with sops into <code>${esc(text.target)}</code>; only its .sops.yaml recipients can read it.`
    : `Saved to <code>${esc(text.target)}</code>, readable only by its owner.`;
}

/** The form. `problems` name keys only; nothing typed is echoed back. */
export function formPage(text, keys, problems = []) {
  const title = text.title || "Secrets needed";
  let body = `<h1>${esc(title)}</h1>`;
  if (text.note) body += `<p class="note">${esc(text.note)}</p>`;
  body += "<p>This page works once, then closes.</p>";
  if (problems.length > 0) {
    body += '<p class="err">Nothing was saved. Please enter every value again:</p><ul class="err">';
    for (const p of problems) body += `<li>${esc(p)}</li>`;
    body += "</ul>";
  }
  body += '<form method="post" autocomplete="off">';
  for (const spec of keys) {
    const name = esc(spec.name);
    body += `<label for="${name}">${name}</label>`;
    if (spec.hint) body += `<small>${esc(spec.hint)}</small>`;
    // new-password (not off, which browsers ignore on password fields)
    // keeps saved logins from being filled in; the data-* attributes ask
    // 1Password, LastPass, Bitwarden and Dashlane to stay out as well.
    body +=
      `<input id="${name}" name="${name}" type="password" required spellcheck="false" ` +
      'autocapitalize="off" autocorrect="off" autocomplete="new-password" ' +
      'data-1p-ignore data-lpignore="true" data-bwignore data-form-type="other">';
  }
  body += "<button>Save</button></form>";
  body += '<p class="muted">Paste each value in; check nothing was filled in for you.</p>';
  body += `<p class="muted">${where(text)}</p>`;
  return shell(title, body);
}

export function savedPage(text) {
  return shell("Saved", `<h1>Saved ✓</h1><p>${where(text)}</p><p>This page is closed now; you can shut the tab.</p>`);
}

const closedPage = () => shell("Closed", "<h1>Already used</h1><p>This page took its one answer and is closed.</p>");
const notFoundPage = () => shell("Not found", "<h1>Not found</h1>");
// A save the server would not accept. Says so, instead of "Not found", so a
// refusal is never mistaken for a wrong link. Nothing was saved.
const refusedPage = (why) => shell("Not saved", `<h1>Not saved</h1><p>${esc(why)} Nothing was saved; ask for a new page.</p>`);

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
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
};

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
 * { problems } naming keys only.
 */
export function validate(keys, form, { quoted = true } = {}) {
  const values = new Map();
  const problems = [];
  for (const spec of keys) {
    const value = (form.get(spec.name) ?? "").trim();
    try {
      checkValue(value, { quoted });
      values.set(spec.name, new Secret(value));
    } catch (e) {
      if (!(e instanceof ValueError)) throw e;
      problems.push(`${spec.name}: ${e.message}`);
    }
  }
  return problems.length > 0 ? { problems } : { values };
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
  const path = `/${token}`;
  let open = true;
  let settle;
  const result = new Promise((resolve, reject) => {
    settle = { resolve, reject };
  });

  const server = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) send(res, 500, notFoundPage(), { Connection: "close" });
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
      return send(res, 200, formPage(text, keys));
    }
    if (req.method !== "POST") return send(res, 405, notFoundPage(), { Allow: "GET, POST" });

    const origin = req.headers.origin;
    if (origin !== undefined && !(origin.startsWith("http://") && allowed.has(origin.slice(7)))) {
      return send(res, 403, refusedPage("The browser sent the form from another origin."));
    }
    if (!(req.headers["content-type"] ?? "").startsWith("application/x-www-form-urlencoded")) {
      return send(res, 415, refusedPage("The form arrived in an unexpected format."));
    }
    let body;
    try {
      body = await readBody(req);
    } catch (e) {
      return send(res, e.status ?? 400, notFoundPage(), { Connection: "close" });
    }
    if (!open) return send(res, 410, closedPage());
    const checked = validate(keys, new URLSearchParams(body), { quoted: !text.sops });
    if (checked.problems) return send(res, 400, formPage(text, keys, checked.problems));

    open = false;
    // "close" also fires when the browser hangs up before the page arrives:
    // the values were received either way.
    res.on("close", () => finish(() => settle.resolve(checked.values)));
    send(res, 200, savedPage(text), { Connection: "close" });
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
