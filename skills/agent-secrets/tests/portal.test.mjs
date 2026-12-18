import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { describe, it } from "node:test";

import { parseKeySpec } from "../scripts/envfile.mjs";
import { closingScript, esc, formPage, same, savedPage, serve } from "../scripts/portal.mjs";

const keys = ["API_TOKEN:Settings → Tokens", "OTHER"].map(parseKeySpec);
const text = { title: "Test <page>", note: "a & b", target: "/tmp/x/.env", sops: false };

function start(opts = {}) {
  let announced;
  const ready = new Promise((r) => (announced = r));
  const portal = serve({ keys, text, timeoutMs: 5000, announce: announced, ...opts });
  return { portal, ready };
}

/** Loads the page as a browser would, for its CSRF token. */
async function csrfOf(url) {
  return (await (await fetch(url)).text()).match(/name="agent-secrets-csrf" value="([0-9a-f]{32})"/)[1];
}

function form(values, csrf) {
  const body = new URLSearchParams(values);
  if (csrf) body.set("agent-secrets-csrf", csrf);
  return { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body };
}

/** A raw request, for headers fetch won't let us set (Host). */
function raw(url, { method = "GET", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = httpRequest({ host: u.hostname, port: u.port, path: u.pathname, method, headers }, (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => resolve({ status: res.statusCode, body: data }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

describe("page", () => {
  it("escapes everything it shows", () => {
    assert.equal(esc(`<a href="x">'&'</a>`), "&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;");
    const html = formPage(text, keys);
    assert.ok(html.includes("Test &lt;page&gt;") && html.includes("a &amp; b"));
    assert.ok(!html.includes("<script"));
  });
  it("keeps browsers and password managers from filling fields", () => {
    const html = formPage(text, keys);
    assert.equal(html.match(/autocomplete="new-password"/g).length, 2);
    assert.ok(html.includes("data-1p-ignore") && html.includes('data-lpignore="true"') && html.includes("data-bwignore"));
  });
  it("ties hints to their fields and carries a CSRF token no key can shadow", () => {
    const html = formPage(text, keys, { csrf: "c".repeat(32), timeoutMs: 900000 });
    assert.match(html, /<span class="hint" id="h0">Settings → Tokens<\/span><input id="API_TOKEN"[^>]*aria-describedby="h0"/);
    assert.match(html, /name="agent-secrets-csrf" value="c{32}"/);
    assert.match(html, /stays open for 15 minutes/);
    assert.match(html, /<meta name="viewport"/);
  });
  it("says where values go", () => {
    assert.match(formPage(text, keys), /readable only by its owner/);
    assert.match(formPage({ ...text, sops: true }, keys), /Encrypted with sops/);
  });
});

describe("saved page", () => {
  const html = savedPage(text, keys, "n".repeat(32));
  it("reads 'you can close this tab' without script, in a polite live region", () => {
    assert.match(html, /<p class="done" id="closing" role="status" aria-live="polite">Saved — you can close this tab<\/p>/);
    assert.match(html, /<code>API_TOKEN<\/code>/);
  });
  it("offers a Keep open button, hidden until the countdown starts", () => {
    assert.match(html, /<button type="button" class="secondary" id="keep" hidden>Keep open<\/button>/);
  });
  it("carries the countdown script under its nonce", () => {
    const script = html.match(/<script nonce="n{32}">([\s\S]*?)<\/script>/)?.[1];
    assert.ok(script, "no nonce'd script");
    for (const part of ["Saved — closing in ", "window.close()", "window.closed", "Saved — you can close this tab", '"Escape"', "k.focus()", "setInterval(tick,1000)", "let n=3"]) {
      assert.ok(script.includes(part), part);
    }
    assert.ok(!/animation|transition/.test(html), "nothing animates");
  });
  it("escapes the nonce and keeps the form script-free", () => {
    assert.ok(closingScript('"><x').startsWith('<script nonce="&quot;&gt;&lt;x">'));
    assert.ok(!formPage(text, keys, { csrf: "c".repeat(32) }).includes("<script"));
  });
});

describe("same", () => {
  it("compares tokens", () => {
    assert.ok(same("abc", "abc"));
    assert.ok(!same("abc", "abd"));
    assert.ok(!same("abc", "abcd"));
  });
});

describe("serve", () => {
  it("serves the form only at its token, with safe headers", async () => {
    const { portal, ready } = start();
    const url = await ready;
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}$/);
    const ok = await fetch(url);
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get("cache-control"), "no-store");
    assert.match(ok.headers.get("content-security-policy"), /default-src 'none'/);
    assert.equal(ok.headers.get("referrer-policy"), "same-origin");
    assert.equal((await fetch(url.replace(/[0-9a-f]{32}$/, "0".repeat(32)))).status, 404);
    portal.close();
    await assert.rejects(portal.result);
  });

  it("refuses other Host headers (DNS rebinding) and cross-origin posts", async () => {
    const { portal, ready } = start();
    const url = await ready;
    assert.equal((await raw(url, { headers: { host: "evil.example" } })).status, 421);
    const cross = await fetch(url, { ...form({ API_TOKEN: "x1", OTHER: "y1" }), headers: { "content-type": "application/x-www-form-urlencoded", origin: "http://evil.example" } });
    assert.equal(cross.status, 403);
    const nullOrigin = await raw(url, { method: "POST", headers: { host: new URL(url).host, origin: "null", "content-type": "application/x-www-form-urlencoded" }, body: "API_TOKEN=a1&OTHER=b1" });
    assert.equal(nullOrigin.status, 403);
    const json = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    assert.equal(json.status, 415);
    portal.close();
    await assert.rejects(portal.result);
  });

  it("re-asks on a bad submission without echoing anything typed", async () => {
    const { portal, ready } = start();
    const url = await ready;
    const res = await fetch(url, form({ API_TOKEN: "typed-secret-value", OTHER: "" }, await csrfOf(url)));
    assert.equal(res.status, 400);
    const body = await res.text();
    assert.ok(!body.includes("typed-secret-value"));
    assert.match(body, /OTHER: the value is empty/);
    assert.match(body, /role="alert"/);
    assert.match(body, /id="OTHER"[^>]*aria-invalid="true"/);
    assert.doesNotMatch(body, /id="API_TOKEN"[^>]*aria-invalid/);
    portal.close();
    await assert.rejects(portal.result);
  });

  it("takes one valid answer, then closes", async () => {
    const { portal, ready } = start();
    const url = await ready;
    const res = await fetch(url, form({ API_TOKEN: "  tok-123  ", OTHER: "o" }, await csrfOf(url)));
    assert.equal(res.status, 200);
    const saved = await res.text();
    assert.ok(!saved.includes("tok-123"));
    assert.match(saved, /Saved — you can close this tab/);
    const nonce = saved.match(/<script nonce="([0-9a-f]{32})">/)[1];
    assert.match(res.headers.get("content-security-policy"), new RegExp(`script-src 'nonce-${nonce}'`));
    const values = await portal.result;
    assert.equal(values.get("API_TOKEN").expose(), "tok-123");
    assert.equal(values.get("OTHER").expose(), "o");
    await assert.rejects(fetch(url));
  });

  it("accepts a same-origin post, as the page's own form sends it", async () => {
    const { portal, ready } = start();
    const url = await ready;
    const res = await fetch(url, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", origin: new URL(url).origin }, body: `API_TOKEN=a1&OTHER=b1&agent-secrets-csrf=${await csrfOf(url)}` });
    assert.equal(res.status, 200);
    assert.equal((await portal.result).get("OTHER").expose(), "b1");
  });

  it("refuses a post without the page's CSRF token, and stays open", async () => {
    const { portal, ready } = start();
    const url = await ready;
    assert.equal((await fetch(url, form({ API_TOKEN: "a1", OTHER: "b1" }))).status, 403);
    assert.equal((await fetch(url, form({ API_TOKEN: "a1", OTHER: "b1" }, "0".repeat(32)))).status, 403);
    const cross = await raw(url, { method: "POST", headers: { host: new URL(url).host, "sec-fetch-site": "cross-site", "content-type": "application/x-www-form-urlencoded" }, body: `API_TOKEN=a1&OTHER=b1&agent-secrets-csrf=${await csrfOf(url)}` });
    assert.equal(cross.status, 403);
    assert.equal((await fetch(url)).status, 200);
    portal.close();
    await assert.rejects(portal.result);
  });

  it("times out", async () => {
    const { portal } = start({ timeoutMs: 50 });
    await assert.rejects(portal.result, (e) => e.timedOut === true);
  });

  it("refuses an oversized body", async () => {
    const { portal, ready } = start();
    const url = await ready;
    const res = await fetch(url, form({ API_TOKEN: "x".repeat(70 * 1024), OTHER: "o" }, await csrfOf(url))).catch(() => ({ status: 413 }));
    assert.equal(res.status, 413);
    portal.close();
    await assert.rejects(portal.result);
  });
});
