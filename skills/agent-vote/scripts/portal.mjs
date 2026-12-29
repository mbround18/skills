// The gallery page: one page on 127.0.0.1 behind a random token that takes
// one ballot, then closes. Local mockups are untrusted, so they're served by
// a second server, each on an origin of its own (http://<random>.localhost),
// and never learn the gallery's token: not from their own URL, a referrer,
// or the page that frames them.

import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";

import { sendFile, typeOf } from "./files.mjs";
import { checkBallot, Draft, isEmpty, MAX_NOTE, result as ballotResult, VoteError } from "./votes.mjs";

const HOST = "127.0.0.1";
const MAX_BODY = 4 * 1024 * 1024;
const asset = (name) => readFileSync(new URL(`../assets/${name}`, import.meta.url), "utf8");

// Scripts and storage work, on the mockup's own origin. It can't navigate
// or open anything outside its frame.
export const SANDBOX = "allow-scripts allow-same-origin allow-forms";

export class PortalError extends Error {
  name = "PortalError";
}

/** 128 random bits as hex. */
export const newToken = () => randomBytes(16).toString("hex");

/** Compares in time that doesn't depend on where the strings differ. */
export function same(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}

const esc = (s) => String(s).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

/** JSON that can sit inside a <script> element without ending it. */
export const scriptJson = (value) => JSON.stringify(value).replaceAll("<", "\\u003c").replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029");

/** The page: a shell, its data as JSON, and the script that builds it as text nodes. */
export function galleryPage(data, nonce) {
  return (
    '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">' +
    `<meta name="robots" content="noindex"><title>${esc(data.title)}</title><style nonce="${nonce}">${asset("page.css")}</style></head>` +
    '<body><main id="app"><noscript><h1>This page needs JavaScript</h1><p>Turn it on to vote, or tell your agent what you think in the chat.</p></noscript></main>' +
    `<script type="application/json" id="data" nonce="${nonce}">${scriptJson(data)}</script>` +
    `<script nonce="${nonce}">${asset("page.js")}</script></body></html>`
  );
}

const plainPage = (title, words) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title></head><body><h1>${esc(title)}</h1><p>${esc(words)}</p></body></html>`;

const BASE_HEADERS = {
  "Cache-Control": "no-store",
  // Nothing of this page's URL, which holds the token, goes to another origin.
  "Referrer-Policy": "same-origin",
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
};
const INERT = "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

function html(res, status, body, extra = {}) {
  res.writeHead(status, { ...BASE_HEADERS, "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": INERT, ...extra });
  res.end(body);
}

function json(res, status, value, extra = {}) {
  res.writeHead(status, { ...BASE_HEADERS, "Content-Type": "application/json", ...extra });
  res.end(JSON.stringify(value));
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

const listen = (server, port) =>
  new Promise((resolve, reject) => {
    server.once("error", (e) => reject(new PortalError(`listening on ${HOST}:${port}: ${e.message}`)));
    server.listen(port, HOST, () => resolve(server.address().port));
  });

/** Serves local mockups, one origin each. `sites` is host label → { files, entry }. */
function mockupServer(sites) {
  return createServer((req, res) => {
    const headers = {
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      // The same limits when it's opened in a tab of its own.
      "Content-Security-Policy": `sandbox ${SANDBOX}`,
    };
    const no = (status, extra = {}) => {
      res.writeHead(status, { ...headers, ...extra, "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not found");
    };
    const { port } = req.socket.address();
    const label = (req.headers.host ?? "").replace(`.localhost:${port}`, "");
    const site = `${label}.localhost:${port}` === req.headers.host ? sites.get(label) : null;
    if (!site) return no(421);
    if (req.method !== "GET" && req.method !== "HEAD") return no(405, { Allow: "GET, HEAD" });
    let path;
    try {
      path = decodeURIComponent(new URL(`http://x${req.url}`).pathname);
    } catch {
      return no(400);
    }
    if (path.endsWith("/")) path += "index.html";
    else if (!site.files.has(path) && site.files.has(`${path}/index.html`)) return no(302, { Location: `${encodeURI(path)}/` });
    // A lookup in the list made at the start: a path can't lead anywhere else.
    const real = site.files.get(path);
    if (!real) return no(404);
    sendFile(req, res, real, { ...headers, "Content-Type": typeOf(path) });
  });
}

/**
 * Serves the gallery until one ballot, a dismissal or `timeoutMs`. `result`
 * resolves with { answered: true, votes, counts, overall } or
 * { answered: false, reason, unsent }, and rejects only when it can't listen.
 */
export function serve({ gallery, timeoutMs, announce, port = 0 }) {
  const token = newToken();
  const csrf = newToken();
  const base = `/${token}`;
  const files = [];
  const sites = new Map();
  const draft = new Draft();
  let open = true;
  let deadline = Infinity;
  let settle;
  const result = new Promise((resolve, reject) => {
    settle = { resolve, reject };
  });

  const server = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) html(res, 500, plainPage("Something went wrong", "Reload the page to try again."), { Connection: "close" });
      else res.destroy();
    });
  });
  const mockups = mockupServer(sites);

  let page;
  /** What the browser is told: URLs and text, never a path on this machine. */
  function describe(mockupPort) {
    const file = (f) => f && `${base}/m/${files.push(f) - 1}`;
    const view = ({ kind, title, caption, file: f, mockup: m }) => {
      if (kind !== "mockup") return { kind, title, caption, src: file(f) };
      let frame = m.frame ?? null;
      if (m.files) {
        const label = newToken();
        sites.set(label, m);
        frame = `http://${label}.localhost:${mockupPort}${m.entry === "/index.html" ? "/" : encodeURI(m.entry)}`;
      }
      return { kind, title, caption, frame, open: frame ?? m.url, why: m.why ?? null, shots: { phone: file(m.shots.phone), desktop: file(m.shots.desktop) } };
    };
    const groups = gallery.groups.map((g) => ({
      title: g.title,
      description: g.description,
      reference: g.reference.map(view),
      items: g.items.map((i) => ({ id: i.id, ...view(i) })),
    }));
    const origins = new Set(groups.flatMap((g) => [...g.reference, ...g.items]).filter((m) => m.frame).map((m) => new URL(m.frame).origin));
    page = {
      frames: origins.size ? [...origins].join(" ") : "'none'",
      data: { title: gallery.title, description: gallery.description, question: gallery.question, groups, base, csrf, sandbox: SANDBOX, maxNote: MAX_NOTE },
    };
  }

  async function handle(req, res) {
    const actual = server.address().port;
    const allowed = new Set([`${HOST}:${actual}`, `localhost:${actual}`]);
    if (!allowed.has(req.headers.host ?? "")) return html(res, 421, plainPage("Not found", "This page was opened through an unexpected host name."));

    const { pathname } = new URL(req.url ?? "/", "http://x");
    const [, first = "", ...rest] = pathname.split("/");
    if (!same(first, token)) return html(res, 404, plainPage("Not found", "There's nothing at this address."));
    const at = rest.join("/");

    if (req.method === "GET" || req.method === "HEAD") {
      if (!open) return html(res, 410, plainPage("Already sent", "This page took its one set of votes and is closed."));
      if (at === "") {
        const nonce = newToken();
        return html(res, 200, galleryPage({ ...page.data, draft, remainingMs: Math.max(0, deadline - Date.now()) }, nonce), {
          "Content-Security-Policy":
            `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; img-src 'self'; media-src 'self'; connect-src 'self'; ` +
            `frame-src ${page.frames}; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
        });
      }
      const file = /^m\/\d{1,6}$/.test(at) ? files[Number(at.slice(2))] : null;
      if (!file) return html(res, 404, plainPage("Not found", "There's nothing at this address."));
      // An SVG opened on its own could run script here; sandbox stops it.
      return sendFile(req, res, file.real, { ...BASE_HEADERS, "Content-Type": file.type, "Content-Security-Policy": `${INERT}; sandbox` });
    }
    if (req.method !== "POST" || !["draft", "submit", "dismiss"].includes(at)) return html(res, 405, plainPage("Not found", "There's nothing at this address."), { Allow: "GET, POST" });

    const refuse = (status, error) => json(res, status, { error });
    const origin = req.headers.origin ?? "";
    if (!(origin.startsWith("http://") && allowed.has(origin.slice(7)))) return refuse(403, "That came from another web page.");
    const site = req.headers["sec-fetch-site"];
    if (site !== undefined && site !== "same-origin") return refuse(403, "That came from another web page.");
    if (!/^application\/json\b/.test(req.headers["content-type"] ?? "")) return refuse(415, "That arrived in an unexpected format.");
    let body;
    try {
      body = JSON.parse(await readBody(req));
    } catch (e) {
      return json(res, e.status ?? 400, { error: "That couldn't be read." }, { Connection: "close" });
    }
    if (!open) return refuse(410, "This page took its one set of votes and is closed.");
    if (!same(body?.csrf ?? "", csrf)) return refuse(403, "That didn't come from this page.");

    let outcome;
    if (at === "dismiss") outcome = { answered: false, reason: "dismissed", unsent: draft.voted };
    else {
      try {
        const ballot = checkBallot(gallery, body);
        if (at === "draft") {
          draft.save(ballot, body);
          return json(res, 200, { saved: true });
        }
        if (isEmpty(ballot)) return refuse(400, "There's nothing to send yet.");
        outcome = { answered: true, ...ballotResult(gallery, ballot) };
      } catch (e) {
        if (e instanceof VoteError) return refuse(400, `Not accepted: ${e.message}.`);
        throw e;
      }
    }

    // Decided synchronously after the open check: a second post, even one
    // in flight at the same moment, finds the page closed.
    open = false;
    // "close", not "finish": it also fires when the browser hangs up before
    // the reply arrives, and the votes were received either way.
    res.on("close", () => finish(outcome));
    json(res, 200, { sent: true }, { Connection: "close" });
  }

  let timer;
  let done = false;
  function finish(outcome, error = null) {
    if (done) return;
    done = true;
    open = false;
    clearTimeout(timer);
    for (const s of [server, mockups]) {
      s.close();
      s.closeAllConnections();
    }
    if (error) settle.reject(error);
    else settle.resolve(outcome);
  }

  (async () => {
    const hasSites = gallery.groups.some((g) => [...g.reference, ...g.items].some((m) => m.mockup?.files));
    describe(hasSites ? await listen(mockups, 0) : null);
    const actual = await listen(server, port);
    if (done) {
      // Interrupted before it was listening.
      server.close();
      mockups.close();
      return;
    }
    deadline = Date.now() + timeoutMs;
    timer = setTimeout(() => finish({ answered: false, reason: "timeout", unsent: draft.voted }), timeoutMs);
    announce(`http://${HOST}:${actual}${base}`);
  })().catch((e) => finish(null, e));

  return { result, close: (reason = "interrupted") => finish({ answered: false, reason, unsent: draft.voted }) };
}
