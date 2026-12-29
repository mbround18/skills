import assert from "node:assert/strict";
import { request } from "node:http";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { parseRange } from "../scripts/files.mjs";
import { parseGallery } from "../scripts/gallery.mjs";
import { scriptJson, serve } from "../scripts/portal.mjs";

const dir = realpathSync(mkdtempSync(join(tmpdir(), "agent-vote-portal-")));
after(() => rmSync(dir, { recursive: true, force: true }));
mkdirSync(join(dir, "site"));
for (const [f, c] of [["a.png", "0123456789"], ["b.png", "bbbb"], ["swap.png", "swap"], ["private.txt", "PRIVATE"], ["site/index.html", "<h1>site</h1>"]]) writeFileSync(join(dir, f), c);

const spec = { title: "T</script><script>alert(1)</script>", groups: [{ id: "g", reference: "b.png", items: [{ id: "a", src: "a.png" }, { id: "s", src: "site" }, { id: "w", src: "swap.png" }] }], question: "Go on?" };

/** A raw request, so paths and headers go out exactly as written. */
const ask = (port, path, { method = "GET", headers = {}, body } = {}) =>
  new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method, headers }, (res) => {
      let text = "";
      res.on("data", (c) => (text += c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on("error", reject);
    req.end(body);
  });

async function portal(t, timeoutMs = 20_000) {
  let url;
  const ready = Promise.withResolvers();
  const p = serve({ gallery: parseGallery(spec, dir), timeoutMs, announce: ready.resolve });
  t.after(() => p.close());
  url = new URL(await ready.promise);
  const port = Number(url.port);
  const get = (path, o) => ask(port, path, o);
  const data = async () => JSON.parse((await get(url.pathname)).text.match(/id="data"[^>]*>(.*?)<\/script>/s)[1]);
  const { csrf, groups } = await data();
  const post = (what, body, headers = {}) =>
    get(`${url.pathname}/${what}`, { method: "POST", headers: { origin: url.origin, "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify({ csrf, ...body }) });
  return { ...p, url, port, base: url.pathname, get, post, data, csrf, groups };
}
const up = { votes: [{ id: "a", vote: "up", note: " nice " }] };

test("a ballot comes back with every item, and the page closes", async (t) => {
  const p = await portal(t);
  assert.equal((await p.post("submit", { ...up, overall: { answer: "No", note: "" } })).status, 200);
  assert.deepEqual(await p.result, {
    answered: true,
    votes: [
      { id: "a", group: "g", vote: "up", note: "nice" },
      { id: "s", group: "g", vote: null, note: null },
      { id: "w", group: "g", vote: null, note: null },
    ],
    counts: { up: 1, down: 0, unvoted: 2 },
    overall: { question: "Go on?", answer: "No", note: null },
  });
  await assert.rejects(p.get(p.base));
});

test("two submits at once: only one counts", async (t) => {
  const p = await portal(t);
  const both = await Promise.allSettled([p.post("submit", up), p.post("submit", { votes: [{ id: "a", vote: "down" }] })]);
  assert.equal(both.filter((r) => r.value?.status === 200).length, 1);
});

test("an unanswered question isn't a yes", async (t) => {
  const p = await portal(t);
  await p.post("submit", up);
  assert.equal((await p.result).overall.answer, null);
});

test("drafts survive a reload but are never a result", async (t) => {
  const p = await portal(t, 700);
  assert.equal((await p.post("draft", { ...up, page: "one", seq: 2 })).status, 200);
  // A save that arrives late doesn't undo the newer one.
  await p.post("draft", { votes: [{ id: "a", vote: "down" }], page: "one", seq: 1 });
  assert.deepEqual((await p.data()).draft.votes, [{ id: "a", vote: "up", note: "nice" }]);
  assert.deepEqual(await p.result, { answered: false, reason: "timeout", unsent: 1 });
});

test("undoing the only vote leaves nothing to send", async (t) => {
  const p = await portal(t);
  await p.post("draft", { ...up, page: "one", seq: 1 });
  await p.post("draft", { votes: [{ id: "a", vote: null, note: "" }], page: "one", seq: 2 });
  assert.equal((await p.data()).draft.votes[0].vote, null);
  assert.equal((await p.post("submit", { votes: [{ id: "a", vote: null }] })).status, 400);
});

test("dismissing is no answer", async (t) => {
  const p = await portal(t);
  await p.post("dismiss", {});
  assert.deepEqual(await p.result, { answered: false, reason: "dismissed", unsent: 0 });
});

test("without the token there's nothing, and other hosts and origins are refused", async (t) => {
  const p = await portal(t);
  for (const path of ["/", `/${"0".repeat(32)}`, `/${"0".repeat(32)}/m/0`, "/m/0", `${p.base.slice(0, -1)}`]) assert.equal((await p.get(path)).status, 404, path);
  assert.equal((await p.get(p.base, { headers: { host: `evil.test:${p.port}` } })).status, 421);
  assert.equal((await p.post("submit", up, { origin: "http://evil.test" })).status, 403);
  assert.equal((await p.post("submit", up, { origin: "null" })).status, 403);
  assert.equal((await p.post("submit", up, { "sec-fetch-site": "same-site" })).status, 403);
  assert.equal((await p.post("submit", { ...up, csrf: "0".repeat(32) })).status, 403);
  assert.equal((await p.post("submit", up, { "content-type": "text/plain" })).status, 415);
  assert.equal((await p.post("submit", "{")).status, 400);
});

test("votes that don't fit the gallery are refused", async (t) => {
  const p = await portal(t);
  const bad = [
    { votes: [{ id: "zzz", vote: "up" }] },
    { votes: [{ id: "a", vote: "yes" }] },
    { votes: [{ id: "a", vote: "up" }, { id: "a", vote: "down" }] },
    { votes: [{ id: "a", vote: "up", note: "x".repeat(2001) }] },
    { overall: { answer: "Maybe" } },
  ];
  for (const b of bad) assert.equal((await p.post("submit", b)).status, 400, JSON.stringify(b).slice(0, 80));
});

test("only listed files are served: no traversal, no swapped-in link", async (t) => {
  const p = await portal(t);
  const paths = ["/m/../../private.txt", "/m/..%2f..%2fprivate.txt", "/m/99", "/m/-1", "/m/0/../private.txt", "/private.txt", "/m/a.png"];
  for (const path of paths) {
    const r = await p.get(p.base + path);
    assert.equal(r.status, 404, path);
    assert.doesNotMatch(r.text, /PRIVATE/);
  }
  const frame = new URL(p.groups[0].items[1].frame);
  const host = { headers: { host: frame.host } };
  assert.match((await ask(frame.port, "/", host)).text, /site/);
  for (const path of ["/../private.txt", "/..%2fprivate.txt", "/%2e%2e/private.txt", "/..%5cprivate.txt", "//private.txt"]) {
    const r = await ask(frame.port, path, host);
    assert.equal(r.status, 404, path);
  }
  assert.equal((await ask(frame.port, "/", { headers: { host: `127.0.0.1:${frame.port}` } })).status, 421);

  const src = p.groups[0].items[2].src;
  assert.equal((await p.get(src)).text, "swap");
  renameSync(join(dir, "swap.png"), join(dir, "old.png"));
  symlinkSync(join(dir, "private.txt"), join(dir, "swap.png"));
  t.after(() => renameSync(join(dir, "old.png"), join(dir, "swap.png")));
  const r = await p.get(src);
  assert.equal(r.status, 404);
  assert.doesNotMatch(r.text, /PRIVATE/);
});

test("byte ranges, so a video can be seeked", async (t) => {
  const p = await portal(t);
  const src = p.groups[0].items[0].src;
  const part = await p.get(src, { headers: { range: "bytes=2-4" } });
  assert.deepEqual([part.status, part.text, part.headers["content-range"]], [206, "234", "bytes 2-4/10"]);
  assert.equal((await p.get(src, { headers: { range: "bytes=50-" } })).status, 416);
  assert.deepEqual(parseRange("bytes=-3", 10), { start: 7, end: 9 });
  assert.deepEqual(parseRange("bytes=5-99", 10), { start: 5, end: 9 });
  assert.equal(parseRange("bytes=0-1,4-5", 10), null);
});

test("titles can't become markup, and the page says so in its policy", async (t) => {
  const p = await portal(t);
  const { text, headers } = await p.get(p.base);
  assert.doesNotMatch(text, /<script>alert/);
  assert.match(headers["content-security-policy"], /default-src 'none'.*frame-ancestors 'none'/);
  assert.doesNotMatch(headers["content-security-policy"], /unsafe/);
  assert.doesNotMatch(text, new RegExp(dir));
  assert.equal(JSON.parse(scriptJson("</script>\u2028")), "</script>\u2028");
});
