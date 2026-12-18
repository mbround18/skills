// Real HTTP against the page server on 127.0.0.1, with the test standing in
// for the person's browser.

import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { describe, it } from "node:test";

import { parseOptions } from "../scripts/agent-confirm.mjs";
import { closingScript, questionPage, same, sentPage, serve, validate } from "../scripts/portal.mjs";

function spec(overrides = {}) {
  return {
    title: "Delete <the> branch?",
    description: "It has **3** commits & <script>alert(1)</script>",
    plain: false,
    options: parseOptions({ optionsJson: JSON.stringify([{ label: "Delete", recommended: true, description: "gone for good" }, "Keep"]) }),
    multi: false,
    other: false,
    ...overrides,
  };
}

function start(overrides = {}, { timeoutMs = 5000 } = {}) {
  let announced;
  const ready = new Promise((r) => (announced = r));
  const portal = serve({ spec: spec(overrides), timeoutMs, announce: announced });
  return { portal, ready };
}

/** The page, plus its CSRF token, as a browser would load it. */
async function load(url) {
  const res = await fetch(url);
  const html = await res.text();
  return { res, html, csrf: html.match(/name="csrf" value="([0-9a-f]{32})"/)?.[1] };
}

/** A raw request, for headers fetch won't let us set (Host, Origin null). */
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

/** Posts like the page's own form: same origin, url-encoded. */
function post(url, fields, headers = {}) {
  const body = new URLSearchParams();
  for (const [k, v] of fields) body.append(k, v);
  return fetch(url, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", origin: new URL(url).origin, ...headers },
    body,
  });
}

describe("page", () => {
  it("escapes the title and description and carries no script", () => {
    const html = questionPage(spec(), { csrf: "c".repeat(32), timeoutMs: 60000 });
    assert.ok(html.includes("Delete &lt;the&gt; branch?"));
    assert.ok(html.includes("<strong>3</strong>"));
    assert.ok(!html.includes("<script"));
  });
  it("marks the recommended option without preselecting it", () => {
    const html = questionPage(spec(), { csrf: "c".repeat(32), timeoutMs: 60000 });
    assert.match(html, /Delete<\/span><span class="rec">Recommended<\/span>/);
    assert.ok(!html.includes(" checked"));
    assert.match(html, /<fieldset[^>]*><legend>Pick one<\/legend>/);
    assert.match(html, /type="radio"[^>]* required aria-describedby="o0d"/);
  });
  it("uses checkboxes and a text box for --multi --other", () => {
    const html = questionPage(spec({ multi: true, other: true }), { csrf: "c".repeat(32), timeoutMs: 60000 });
    assert.match(html, /type="checkbox"/);
    assert.ok(!html.includes(" required"));
    assert.match(html, /<textarea id="other_text" name="other_text"/);
    assert.match(html, /<label class="sr" for="other_text">/);
  });
});

describe("end state", () => {
  const html = sentPage({ answer: "<Keep>" }, "n".repeat(32));
  it("reads 'you can close this tab' without script, in a polite live region", () => {
    assert.match(html, /<p class="done" id="closing" role="status" aria-live="polite">Sent — you can close this tab<\/p>/);
    assert.ok(html.includes("&lt;Keep&gt;"));
  });
  it("offers a Keep open button, hidden until the countdown starts", () => {
    assert.match(html, /<button type="button" class="secondary" id="keep" hidden>Keep open<\/button>/);
  });
  it("carries the countdown script under its nonce", () => {
    const script = html.match(/<script nonce="n{32}">([\s\S]*?)<\/script>/)?.[1];
    assert.ok(script, "no nonce'd script");
    for (const part of ["closing in ", "window.close()", "window.closed", "you can close this tab", '"Escape"', "k.focus()", "setInterval(tick,1000)", "let n=3"]) {
      assert.ok(script.includes(part), part);
    }
    assert.ok(!/animation|transition/.test(html), "nothing animates");
  });
  it("escapes the nonce and keeps the question page script-free", () => {
    assert.ok(closingScript('"><x').startsWith('<script nonce="&quot;&gt;&lt;x">'));
    assert.ok(!questionPage(spec(), { csrf: "c".repeat(32), timeoutMs: 60000 }).includes("<script"));
  });
});

describe("validate", () => {
  const form = (pairs) => new URLSearchParams(pairs);
  it("takes one choice in single mode", () => {
    assert.deepEqual(validate(spec(), form([["choice", "1"]])), { answer: "Keep", choices: ["Keep"], other: null });
    assert.ok(validate(spec(), form([["choice", "0"], ["choice", "1"]])).problems);
    assert.ok(validate(spec(), form([])).problems);
    assert.ok(validate(spec(), form([["choice", "7"]])).problems);
    assert.ok(validate(spec(), form([["choice", "other"]])).problems, "other without --other");
  });
  it("takes several in multi mode, in option order", () => {
    const s = spec({ multi: true });
    assert.deepEqual(validate(s, form([["choice", "1"], ["choice", "0"]])), { answer: "Delete, Keep", choices: ["Delete", "Keep"], other: null });
    assert.ok(validate(s, form([])).problems);
  });
  it("takes a typed answer with --other", () => {
    const s = spec({ other: true });
    assert.deepEqual(validate(s, form([["choice", "other"], ["other_text", "  only the old ones \r\n"]])), { answer: "only the old ones", choices: [], other: "only the old ones" });
    assert.equal(validate(s, form([["other_text", "typed, no radio"]])).other, "typed, no radio");
    assert.ok(validate(s, form([["choice", "other"], ["other_text", " "]])).problems);
    assert.ok(validate(s, form([["choice", "0"], ["other_text", "but also this"]])).problems, "ambiguous single answer");
    assert.ok(validate(spec(), form([["choice", "0"], ["other_text", "x"]])).problems, "text without --other");
    const m = validate(spec({ multi: true, other: true }), form([["choice", "1"], ["other_text", "and tags"]]));
    assert.deepEqual(m, { answer: "Keep, and tags", choices: ["Keep"], other: "and tags" });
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
  it("serves only at its token on 127.0.0.1, with safe headers", async () => {
    const { portal, ready } = start();
    const url = await ready;
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}$/);
    const { res, csrf } = await load(url);
    assert.equal(res.status, 200);
    assert.ok(csrf);
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.match(res.headers.get("content-security-policy"), /default-src 'none'/);
    assert.equal(res.headers.get("referrer-policy"), "same-origin");
    assert.equal(res.headers.get("x-frame-options"), "DENY");
    assert.equal((await fetch(url.replace(/[0-9a-f]{32}$/, "0".repeat(32)))).status, 404);
    assert.equal((await fetch(new URL(url).origin + "/")).status, 404);
    portal.close();
    assert.deepEqual(await portal.result, { answered: false, reason: "interrupted" });
  });

  it("refuses foreign Host, cross-origin, null-origin, cross-site and wrong-type posts", async () => {
    const { portal, ready } = start();
    const url = await ready;
    const { csrf } = await load(url);
    const good = [["csrf", csrf], ["choice", "0"]];
    const host = new URL(url).host;
    const body = new URLSearchParams(good).toString();
    const ct = { "content-type": "application/x-www-form-urlencoded" };

    assert.equal((await raw(url, { headers: { host: "evil.example" } })).status, 421);
    assert.equal((await raw(url, { method: "POST", headers: { ...ct, host: `evil.example:${new URL(url).port}` }, body })).status, 421);
    assert.equal((await post(url, good, { origin: "http://evil.example" })).status, 403);
    assert.equal((await post(url, good, { origin: "http://127.0.0.1:1" })).status, 403, "another port is another origin");
    assert.equal((await raw(url, { method: "POST", headers: { ...ct, host, origin: "null" }, body })).status, 403);
    assert.equal((await raw(url, { method: "POST", headers: { ...ct, host, "sec-fetch-site": "cross-site" }, body })).status, 403);
    assert.equal((await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status, 415);
    assert.equal((await fetch(url, { method: "PUT" })).status, 405);
    // Still open: none of those counted as an answer.
    assert.equal((await fetch(url)).status, 200);
    portal.close();
    assert.equal((await portal.result).reason, "interrupted");
  });

  it("refuses a post without the page's CSRF token", async () => {
    const { portal, ready } = start();
    const url = await ready;
    assert.equal((await post(url, [["choice", "0"]])).status, 403);
    assert.equal((await post(url, [["csrf", "0".repeat(32)], ["choice", "0"]])).status, 403);
    assert.match(await (await post(url, [["choice", "0"]])).text(), /didn&#39;t come from this page/);
    assert.equal((await fetch(url)).status, 200);
    portal.close();
    await portal.result;
  });

  it("takes one answer, then closes", async () => {
    const { portal, ready } = start();
    const url = await ready;
    const { csrf } = await load(url);
    const res = await post(url, [["csrf", csrf], ["choice", "0"], ["action", "send"]]);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /Sent — you can close this tab/);
    // The end page's CSP allows exactly its own script, by nonce.
    const nonce = html.match(/<script nonce="([0-9a-f]{32})">/)[1];
    assert.match(res.headers.get("content-security-policy"), new RegExp(`script-src 'nonce-${nonce}'`));
    assert.deepEqual(await portal.result, { answered: true, answer: "Delete", choices: ["Delete"], other: null });
    await assert.rejects(post(url, [["csrf", csrf], ["choice", "1"]]), "the server is gone");
  });

  it("answers only the first of two posts sent at once", async () => {
    const { portal, ready } = start();
    const url = await ready;
    const { csrf } = await load(url);
    const [a, b] = await Promise.allSettled([post(url, [["csrf", csrf], ["choice", "0"]]), post(url, [["csrf", csrf], ["choice", "1"]])]);
    const statuses = [a, b].map((r) => (r.status === "fulfilled" ? r.value.status : "gone"));
    assert.equal(statuses.filter((s) => s === 200).length, 1, String(statuses));
    const outcome = await portal.result;
    assert.ok(outcome.answered);
  });

  it("re-asks on an invalid answer, keeping what was picked", async () => {
    const { portal, ready } = start({ other: true });
    const url = await ready;
    const { csrf } = await load(url);
    const res = await post(url, [["csrf", csrf], ["choice", "other"], ["other_text", ""]]);
    assert.equal(res.status, 400);
    const html = await res.text();
    assert.match(html, /role="alert"/);
    assert.match(html, /value="other" checked/);
    const ok = await post(url, [["csrf", csrf], ["choice", "other"], ["other_text", "<b>only</b> drafts"]]);
    assert.equal(ok.status, 200);
    assert.ok((await ok.text()).includes("&lt;b&gt;only&lt;/b&gt; drafts"));
    assert.deepEqual(await portal.result, { answered: true, answer: "<b>only</b> drafts", choices: [], other: "<b>only</b> drafts" });
  });

  it("takes several choices with --multi", async () => {
    const { portal, ready } = start({ multi: true, other: true });
    const url = await ready;
    const { csrf } = await load(url);
    const res = await post(url, [["csrf", csrf], ["choice", "0"], ["choice", "1"], ["choice", "other"], ["other_text", "archive it"]]);
    assert.equal(res.status, 200);
    assert.deepEqual(await portal.result, { answered: true, answer: "Delete, Keep, archive it", choices: ["Delete", "Keep"], other: "archive it" });
  });

  it("dismissing is not an answer", async () => {
    const { portal, ready } = start();
    const url = await ready;
    const { csrf } = await load(url);
    const res = await post(url, [["csrf", csrf], ["action", "dismiss"]]);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /No answer was sent/);
    assert.match(html, /id="keep" hidden>Keep open/);
    assert.match(html, /<script nonce="[0-9a-f]{32}">/);
    assert.deepEqual(await portal.result, { answered: false, reason: "dismissed" });
  });

  it("times out without an answer", async () => {
    const { portal, ready } = start({}, { timeoutMs: 80 });
    const url = await ready;
    assert.deepEqual(await portal.result, { answered: false, reason: "timeout" });
    await assert.rejects(fetch(url));
  });

  it("refuses an oversized body", async () => {
    const { portal, ready } = start({ other: true });
    const url = await ready;
    const { csrf } = await load(url);
    const res = await post(url, [["csrf", csrf], ["choice", "other"], ["other_text", "x".repeat(70 * 1024)]]).catch(() => ({ status: 413 }));
    assert.equal(res.status, 413);
    portal.close();
    assert.equal((await portal.result).reason, "interrupted");
  });
});
