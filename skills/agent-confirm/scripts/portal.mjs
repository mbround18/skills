// The question page: one page on 127.0.0.1 behind a random token that
// takes one answer, then closes. No script on the question; the end page
// carries one nonce'd script, the closing countdown. Every piece of text
// is escaped. Refuses foreign Host headers (DNS rebinding), cross-origin
// posts, and posts without the page's own CSRF token.

import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";

import { esc, inline, renderMarkdown, renderPlain } from "./markdown.mjs";

const MAX_BODY = 64 * 1024;
export const MAX_OTHER = 4000;

export class PortalError extends Error {
  name = "PortalError";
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

const STYLE = `
:root{color-scheme:light dark;--bg:#fafaf7;--card:#fff;--fg:#1c1c1e;--muted:#5f5f66;--line:#c9c9cf;--accent:#3346b0;--accent-bg:#eef0ff;--rec:#1f6f3a;--err:#b3261e;--focus:#e8a100}
@media (prefers-color-scheme:dark){:root{--bg:#18181a;--card:#222226;--fg:#ececef;--muted:#a6a6ae;--line:#4a4a52;--accent:#9aa8ff;--accent-bg:#2a2f52;--rec:#7fd69b;--err:#f2b8b5;--focus:#ffc94d}}
*{box-sizing:border-box}
body{font:17px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif;margin:0;background:var(--bg);color:var(--fg)}
main{max-width:38rem;margin:0 auto;padding:1.5rem 1rem 3rem}
h1{font-size:1.6rem;line-height:1.25;margin:.2rem 0 1rem}
h2,h3,h4{font-size:1.1rem;margin:1.2rem 0 .4rem}
.eyebrow{margin:0;color:var(--muted);font-size:.9rem}
.desc{margin-bottom:1.25rem;overflow-wrap:anywhere}
.desc .plain{white-space:pre-wrap}
.desc blockquote{margin:.6rem 0;padding:.1rem .9rem;border-left:4px solid var(--line);color:var(--muted)}
pre{overflow-x:auto;padding:.7rem;border-radius:8px;background:var(--card);border:1px solid var(--line);font-size:.9rem}
code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.92em}
a{color:var(--accent)}
fieldset{border:0;margin:0;padding:0;min-width:0}
legend{font-weight:650;margin-bottom:.6rem;padding:0}
.opt{display:flex;gap:.8rem;align-items:flex-start;min-height:3.25rem;margin:.55rem 0;padding:.85rem 1rem;border:2px solid var(--line);border-radius:12px;background:var(--card);cursor:pointer}
.opt:hover{border-color:var(--accent)}
.opt:has(input:checked){border-color:var(--accent);background:var(--accent-bg)}
.opt:has(input:focus-visible){outline:3px solid var(--focus);outline-offset:2px}
.opt input{width:1.4rem;height:1.4rem;margin:.15rem 0 0;flex:none;accent-color:var(--accent)}
.opt .label{font-weight:650}
.opt .note{display:block;color:var(--muted);font-size:.95rem}
.rec{display:inline-block;margin-left:.4rem;padding:0 .5rem;border:1px solid var(--rec);border-radius:999px;color:var(--rec);font-size:.8rem;font-weight:600;vertical-align:.1em}
textarea{display:block;width:100%;min-height:5.5rem;margin:.2rem 0 0;padding:.7rem;font:inherit;border:2px solid var(--line);border-radius:10px;background:var(--card);color:inherit}
textarea:focus-visible{outline:3px solid var(--focus);outline-offset:2px;border-color:var(--accent)}
.actions{display:flex;flex-wrap:wrap;gap:.75rem;margin-top:1.5rem}
button{min-height:3rem;padding:.7rem 1.4rem;font:inherit;font-weight:650;border-radius:10px;cursor:pointer}
button:focus-visible{outline:3px solid var(--focus);outline-offset:2px}
.primary{flex:1 1 12rem;border:0;background:var(--accent);color:var(--bg)}
.secondary{flex:0 1 auto;border:2px solid var(--line);background:transparent;color:var(--fg)}
.problems{padding:.8rem 1rem;border:2px solid var(--err);border-radius:10px;color:var(--err)}
.problems:focus{outline:3px solid var(--focus)}
.problems ul{margin:.3rem 0 0;padding-left:1.2rem}
.muted{color:var(--muted);font-size:.9rem}
.done{font-size:1.1rem;font-weight:600}
#keep{margin:.2rem 0 1rem}
.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
`.replace(/\n/g, "");

function shell(title, body) {
  return (
    '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    `<meta name="robots" content="noindex"><title>${esc(title)}</title><style>${STYLE}</style></head>` +
    `<body><main>${body}</main></body></html>`
  );
}

function minutes(ms) {
  const m = Math.max(1, Math.round(ms / 60000));
  return m === 1 ? "a minute" : m < 120 ? `${m} minutes` : `${Math.round(m / 60)} hours`;
}

/**
 * The question. `prior` ({ picked: Set, otherText }) keeps what the person
 * chose when the page comes back with problems; nothing is ever preselected
 * otherwise, the recommended option included.
 */
export function questionPage(spec, { csrf, timeoutMs, problems = [], prior = null } = {}) {
  const picked = prior?.picked ?? new Set();
  const type = spec.multi ? "checkbox" : "radio";
  const required = spec.multi ? "" : " required";
  let body = '<p class="eyebrow">Your agent is asking</p>';
  body += `<h1 id="q">${esc(spec.title)}</h1>`;
  if (problems.length > 0) {
    body += '<div class="problems" role="alert" tabindex="-1" autofocus><strong>Not sent yet.</strong><ul>';
    for (const p of problems) body += `<li>${esc(p)}</li>`;
    body += "</ul></div>";
  }
  if (spec.description) {
    body += `<div class="desc" id="d">${spec.plain ? renderPlain(spec.description) : renderMarkdown(spec.description)}</div>`;
  }
  body += '<form method="post" autocomplete="off">';
  body += `<input type="hidden" name="csrf" value="${esc(csrf)}">`;
  const describedBy = spec.description ? ' aria-describedby="d"' : "";
  body += `<fieldset${describedBy}><legend>${spec.multi ? "Pick all that apply" : "Pick one"}</legend>`;
  spec.options.forEach((opt, i) => {
    const id = `o${i}`;
    const checked = picked.has(String(i)) ? " checked" : "";
    const desc = opt.description ? ` aria-describedby="${id}d"` : "";
    body += `<label class="opt" for="${id}"><input type="${type}" id="${id}" name="choice" value="${i}"${checked}${required}${desc}>`;
    body += `<span><span class="label">${esc(opt.label)}</span>`;
    if (opt.recommended) body += '<span class="rec">Recommended</span>';
    if (opt.description) body += `<span class="note" id="${id}d">${inline(opt.description)}</span>`;
    body += "</span></label>";
  });
  if (spec.other) {
    const checked = picked.has("other") ? " checked" : "";
    body += `<label class="opt" for="oo"><input type="${type}" id="oo" name="choice" value="other"${checked}${required} aria-describedby="ood">`;
    body += '<span><span class="label">Something else</span><span class="note" id="ood">Type your answer in the box below.</span></span></label>';
    body += '<label class="sr" for="other_text">Your own answer</label>';
    body += `<textarea id="other_text" name="other_text" maxlength="${MAX_OTHER}" placeholder="Your own answer">${esc(prior?.otherText ?? "")}</textarea>`;
  }
  body += "</fieldset>";
  body += '<div class="actions"><button class="primary" name="action" value="send">Send answer</button>';
  body += '<button class="secondary" name="action" value="dismiss" formnovalidate>Dismiss without answering</button></div>';
  body += "</form>";
  body += `<p class="muted">This page takes one answer, then closes. It stays open for ${minutes(timeoutMs)}. Dismissing, closing it or letting it time out is never a yes.</p>`;
  return shell(spec.title, body);
}

/**
 * The end state's countdown: "Sent — closing in 3…2…1" in a polite live
 * region, then window.close(). Browsers only let a script close a tab it
 * opened, so if the tab is still there shortly after, the text falls back
 * to "you can close this tab" and never looks stuck. "Keep open" (focused,
 * so Enter or Space stops it) and Escape cancel. Text only: nothing moves,
 * so prefers-reduced-motion has nothing to turn off. Without script, the
 * page simply reads "Sent — you can close this tab".
 */
export function closingScript(nonce, done = "Sent") {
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
export function closingMarkup(done = "Sent") {
  return (
    `<p class="done" id="closing" role="status" aria-live="polite">${esc(done)} — you can close this tab</p>` +
    '<button type="button" class="secondary" id="keep" hidden>Keep open</button>'
  );
}

export function sentPage(outcome, nonce) {
  return shell(
    "Sent",
    `<h1>Sent</h1>${closingMarkup("Sent")}<p>Your answer: <strong>${esc(outcome.answer)}</strong></p><p class="muted">The page is closed now; your agent has the answer.</p>${nonce ? closingScript(nonce, "Sent") : ""}`,
  );
}

const dismissedPage = (nonce) =>
  shell("Dismissed", `<h1>Dismissed</h1>${closingMarkup("Dismissed")}<p>No answer was sent. Your agent was told you dismissed it.</p>${nonce ? closingScript(nonce, "Dismissed") : ""}`);
const closedPage = () => shell("Closed", "<h1>Already answered</h1><p>This page took its one answer and is closed.</p>");
const notFoundPage = () => shell("Not found", "<h1>Not found</h1>");
// A post the server would not accept. Says so, instead of "Not found", so a
// refusal is never mistaken for a dead link.
const refusedPage = (why) => shell("Not sent", `<h1>Not sent</h1><p>${esc(why)} Nothing was sent; ask your agent for a new page.</p>`);

const HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  // Not no-referrer: under that policy a form POST carries `Origin: null`
  // (Fetch spec), which the origin check has to refuse, so the page could
  // never be submitted (agent-secrets shipped that bug). same-origin sends
  // the referrer only back to this server.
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
 * Checks one submission against the question. Returns
 * { answer, choices, other } or { problems, prior }.
 */
export function validate(spec, form) {
  const values = form.getAll("choice");
  const otherText = (form.get("other_text") ?? "").replace(/\r\n?/g, "\n").trim();
  const prior = { picked: new Set(values), otherText };
  const problems = [];
  const picked = new Set();
  let otherPicked = false;

  for (const v of values) {
    if (v === "other" && spec.other) otherPicked = true;
    else if (/^\d{1,3}$/.test(v) && Number(v) < spec.options.length) picked.add(Number(v));
    else problems.push("The page sent an option this question doesn't have.");
  }
  if (!spec.multi && values.length > 1) problems.push("Pick only one option.");
  if (otherText && !spec.other) problems.push("This question doesn't take a typed answer.");
  if (otherText.length > MAX_OTHER) problems.push(`Keep your own answer under ${MAX_OTHER} characters.`);
  if (spec.other && otherText && !otherPicked) {
    // Typing in the box is choosing it, unless a different single answer
    // was picked too: then which one was meant is a guess, so ask.
    if (spec.multi || picked.size === 0) otherPicked = true;
    else problems.push(`You picked “${spec.options[[...picked][0]].label}” and also typed an answer. Pick “Something else” to send what you typed, or clear the box.`);
  }
  if (otherPicked && !otherText) problems.push("Type your answer in the box, or pick another option.");
  if (picked.size === 0 && !otherPicked && problems.length === 0) {
    problems.push(spec.multi ? "Pick at least one option." : "Pick an option.");
  }
  if (problems.length > 0) return { problems: [...new Set(problems)], prior };

  const choices = spec.options.filter((_, i) => picked.has(i)).map((o) => o.label);
  const other = otherPicked ? otherText : null;
  const answer = spec.multi ? [...choices, ...(other === null ? [] : [other])].join(", ") : (choices[0] ?? other);
  return { answer, choices, other };
}

/**
 * Serves the question until one answer, a dismissal or `timeoutMs`.
 * `result` resolves with { answered: true, answer, choices, other } or
 * { answered: false, reason: "timeout" | "dismissed" | "interrupted" }, and
 * rejects only when the server can't listen.
 */
export function serve({ spec, timeoutMs, announce, port = 0 }) {
  const host = "127.0.0.1";
  const token = newToken();
  const csrf = newToken();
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
    const allowed = new Set([`127.0.0.1:${actual}`, `localhost:${actual}`]);
    if (!allowed.has(req.headers.host ?? "")) return send(res, 421, refusedPage("This page was opened through an unexpected host name."));

    const url = new URL(req.url ?? "/", "http://x");
    if (!same(url.pathname, path)) return send(res, 404, notFoundPage());

    if (req.method === "GET" || req.method === "HEAD") {
      if (!open) return send(res, 410, closedPage());
      return send(res, 200, questionPage(spec, { csrf, timeoutMs }));
    }
    if (req.method !== "POST") return send(res, 405, notFoundPage(), { Allow: "GET, POST" });

    const origin = req.headers.origin;
    if (origin !== undefined && !(origin.startsWith("http://") && allowed.has(origin.slice(7)))) {
      return send(res, 403, refusedPage("The answer came from another web page."));
    }
    const site = req.headers["sec-fetch-site"];
    if (site !== undefined && site !== "same-origin" && site !== "none") {
      return send(res, 403, refusedPage("The answer came from another web page."));
    }
    if (!(req.headers["content-type"] ?? "").startsWith("application/x-www-form-urlencoded")) {
      return send(res, 415, refusedPage("The answer arrived in an unexpected format."));
    }
    let body;
    try {
      body = await readBody(req);
    } catch (e) {
      return send(res, e.status ?? 400, notFoundPage(), { Connection: "close" });
    }
    if (!open) return send(res, 410, closedPage());
    const form = new URLSearchParams(body);
    if (!same(form.get("csrf") ?? "", csrf)) {
      return send(res, 403, refusedPage("The answer didn't come from this page."));
    }

    let outcome;
    let page;
    const nonce = newToken();
    if (form.get("action") === "dismiss") {
      outcome = { answered: false, reason: "dismissed" };
      page = dismissedPage(nonce);
    } else {
      const checked = validate(spec, form);
      if (checked.problems) return send(res, 400, questionPage(spec, { csrf, timeoutMs, problems: checked.problems, prior: checked.prior }));
      outcome = { answered: true, ...checked };
      page = sentPage(checked, nonce);
    }

    // Decided synchronously after the open check: a second post, even one
    // in flight at the same moment, finds the page closed.
    open = false;
    // "close", not "finish": it also fires when the browser hangs up before
    // the reply arrives, and the answer was received either way.
    res.on("close", () => finish(outcome));
    send(res, 200, page, { Connection: "close", ...endHeaders(nonce) });
  }

  let timer;
  let done = false;
  function finish(outcome, error = null) {
    if (done) return;
    done = true;
    open = false;
    clearTimeout(timer);
    server.close();
    server.closeAllConnections();
    if (error) settle.reject(error);
    else settle.resolve(outcome);
  }

  server.on("error", (e) => finish(null, new PortalError(`listening on ${host}:${port}: ${e.message}`)));
  server.listen(port, host, () => {
    timer = setTimeout(() => finish({ answered: false, reason: "timeout" }), timeoutMs);
    announce(`http://${host}:${server.address().port}${path}`);
  });

  return { result, close: (reason = "interrupted") => finish({ answered: false, reason }) };
}
