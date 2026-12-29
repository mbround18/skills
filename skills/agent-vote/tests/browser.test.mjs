// The page in a real browser. Skipped where there's no Chrome or Chromium
// (set CHROME_BIN to point at one).

import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";

import { parseGallery, probeMockups } from "../scripts/gallery.mjs";
import { serve } from "../scripts/portal.mjs";
import { findBrowser, launchBrowser } from "./browser.mjs";
import { png } from "./samples.mjs";

const skip = findBrowser() ? false : "no Chrome or Chromium here; set CHROME_BIN";
const DESKTOP = { width: 1280, height: 800 };
const PHONE = { width: 390, height: 844, mobile: true };

// Tries everything a page in a frame could: read its framer, its URL, a
// referrer; reach the gallery; navigate it away; open a window; vote by message.
const HOSTILE = `<!doctype html><body><h1>Innocent</h1><script>
(async () => {
  const got = {};
  const attempt = async (name, f) => { try { got[name] = String(await f()); } catch (e) { got[name] = "blocked"; } };
  await attempt("parentUrl", () => parent.location.href);
  await attempt("parentDom", () => parent.document.body.innerHTML);
  await attempt("referrer", () => document.referrer);
  await attempt("ancestors", () => [...(location.ancestorOrigins ?? [])].join());
  await attempt("popup", () => window.open("about:blank") ? "opened" : "blocked");
  const gallery = location.ancestorOrigins?.[0];
  await attempt("read", async () => (await fetch(gallery + "/")).status);
  await attempt("vote", async () => (await fetch(gallery + "/submit", { method: "POST", headers: { "content-type": "application/json" }, body: '{"votes":[{"id":"evil","vote":"up"}]}' })).status);
  for (const m of [{ vote: "up", id: "evil" }, "submit", { type: "submit" }]) parent.postMessage(m, "*");
  await attempt("navigate", () => { top.location = "http://127.0.0.1:1/"; return "tried"; });
  document.title = "done";
  await fetch("/report?" + encodeURIComponent(JSON.stringify(got))).catch(() => {});
})();
</script>`;

describe("in a browser", { skip, concurrency: true }, () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "agent-vote-page-")));
  let browser;
  before(async () => {
    [[60, 70, 120], [150, 60, 60], [70, 110, 80]].forEach((c, i) => writeFileSync(join(dir, `p${i + 1}.png`), png(120, 180, c)));
    writeFileSync(join(dir, "sheet.png"), png(180, 120, [60, 70, 120]));
    cpSync(new URL("fixtures/clip.webm", import.meta.url), join(dir, "clip.webm"));
    mkdirSync(join(dir, "site"));
    writeFileSync(join(dir, "site/index.html"), '<!doctype html><link rel="stylesheet" href="a.css"><h1>Site</h1><button onclick="this.textContent=\'Clicked\'">Press</button>');
    writeFileSync(join(dir, "site/a.css"), "h1 { color: rgb(1, 2, 3) }");
    writeFileSync(join(dir, "evil.html"), HOSTILE);
    browser = await launchBrowser();
  });
  after(async () => {
    await browser?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function show(t, spec, view = DESKTOP, timeoutMs = 60_000) {
    const ready = Promise.withResolvers();
    const gallery = await probeMockups(parseGallery({ title: "Pick", ...spec }, dir));
    const portal = serve({ gallery, timeoutMs, announce: ready.resolve });
    t.after(() => portal.close());
    const url = await ready.promise;
    const page = await browser.open(url, view);
    t.after(() => page.close().catch(() => {}));
    let settled = false;
    portal.result.then(() => (settled = true));
    return { page, url, result: portal.result, settled: () => settled };
  }
  const CHARACTERS = {
    groups: [{ id: "mira", title: "Mira", reference: [{ src: "sheet.png", title: "Sheet" }], items: ["p1.png", "p2.png", { id: "three", src: "p3.png", title: "<b>Three</b>", caption: "<img src=x onerror=alert(1)>" }] }],
    question: "Good enough to go on?",
  };
  const card = (n) => `.item:nth-child(${n})`;
  const pressed = (n) => `[...document.querySelectorAll("${card(n)} .thumb")].map((b) => b.getAttribute("aria-pressed")).join()`;

  for (const [name, view] of [["desktop", DESKTOP], ["phone", PHONE]]) {
    test(`${name}: vote, undo, note, reload, answer and send`, async (t) => {
      const { page, result, settled } = await show(t, CHARACTERS, view);
      assert.equal(await page.eval("document.documentElement.scrollWidth <= innerWidth"), true);
      const beside = await page.eval('document.querySelector(".items").getBoundingClientRect().left >= document.querySelector(".ref").getBoundingClientRect().right');
      assert.equal(beside, name === "desktop");
      await page.click(`${card(1)} .up`);
      await page.click(`${card(2)} .down`);
      assert.equal(await page.eval(pressed(2)), "false,true");
      await page.click(".bar button:first-child"); // Undo
      assert.equal(await page.eval(pressed(2)), "false,false");
      await page.click(`${card(2)} .note button`);
      await page.type("coat is wrong, u d z");
      await page.click(`${card(2)} .down`);
      await page.until("fetch(location.href).then((r) => r.text()).then((x) => x.includes('coat is wrong') && x.includes('\"vote\":\"down\"'))", "the draft to be saved");
      await page.reload();
      assert.equal(await page.eval(pressed(1)), "true,false");
      assert.equal(await page.eval(pressed(2)), "false,true");
      assert.equal(await page.eval(`document.querySelector("${card(2)} textarea").value`), "coat is wrong, u d z");
      assert.match(await page.eval('document.querySelector(".missing").textContent'), /1 item goes back as “not voted”.*no answer yet/);
      assert.equal(await page.eval('document.querySelectorAll(".answer[aria-pressed=true]").length'), 0);
      assert.equal(settled(), false);
      await page.click(".answer:last-child");
      await page.click(".send");
      assert.deepEqual(await result, {
        answered: true,
        votes: [
          { id: "p1.png", group: "mira", vote: "up", note: null },
          { id: "p2.png", group: "mira", vote: "down", note: "coat is wrong, u d z" },
          { id: "three", group: "mira", vote: null, note: null },
        ],
        counts: { up: 1, down: 1, unvoted: 1 },
        overall: { question: "Good enough to go on?", answer: "No", note: null },
      });
      await page.until('document.querySelector("h1").textContent === "Sent"');
    });
  }

  test("the keyboard votes on the item it's on, and nowhere else", async (t) => {
    const { page } = await show(t, CHARACTERS);
    await page.key("u");
    assert.match(await page.eval('document.querySelector(".tally").textContent'), /^0 up, 0 down/);
    await page.key("ArrowRight");
    await page.key("u");
    await page.key("ArrowRight");
    await page.key("d");
    assert.match(await page.eval('document.querySelector(".tally").textContent'), /^1 up, 1 down/);
    await page.key("Enter");
    await page.until('document.querySelector("dialog").open');
    await page.key("ArrowRight");
    assert.equal(await page.eval('document.querySelector("#large-title").textContent'), "<b>Three</b>");
    await page.key("u");
    await page.key("z");
    await page.key("z");
    assert.match(await page.eval('document.querySelector(".tally").textContent'), /^1 up, 0 down/);
    await page.key("Escape");
    await page.until('!document.querySelector("dialog").open');
  });

  test("titles and captions stay text", async (t) => {
    const { page } = await show(t, CHARACTERS);
    assert.equal(await page.eval(`document.querySelector("${card(3)} h3").textContent`), "<b>Three</b>");
    assert.equal(await page.eval('document.querySelectorAll("b, img[src=x]").length'), 0);
  });

  test("closing the tab without sending is no answer", async (t) => {
    const { page, result, settled } = await show(t, CHARACTERS, DESKTOP, 4000);
    await page.click(`${card(1)} .up`);
    await page.until("fetch(location.href).then((r) => r.text()).then((x) => x.includes('\"vote\":\"up\"'))");
    await page.close();
    assert.equal(settled(), false);
    assert.deepEqual(await result, { answered: false, reason: "timeout", unsent: 1 });
  });

  test("a page whose time is up says so", async (t) => {
    const { page, result } = await show(t, CHARACTERS, DESKTOP, 2500);
    assert.equal((await result).answered, false);
    await page.until('document.querySelector("h1").textContent === "This page is closed"');
  });

  test("a video plays and seeks", async (t) => {
    const { page } = await show(t, { items: ["clip.webm"] });
    await page.until('document.querySelector("video").readyState >= 1');
    await page.eval('(() => { const v = document.querySelector("video"); v.currentTime = 4; return new Promise((r) => v.addEventListener("seeked", r, { once: true })).then(() => 0); })()');
    assert.equal(await page.eval('Math.round(document.querySelector("video").currentTime)'), 4);
    await page.eval('document.querySelector("video").play()');
    await page.until('document.querySelector("video").currentTime > 4.2');
  });

  test("a mockup shows at both widths, and works in the large view", async (t) => {
    const { page } = await show(t, { items: ["site"] });
    await page.until('[...document.querySelectorAll(".item iframe")].map((f) => f.offsetWidth).join() === "1280,390"');
    await page.click(".cover");
    await page.until('document.querySelector(".candidate iframe")');
    // A close event that arrives late must not empty the view.
    await page.eval('document.querySelector("dialog").dispatchEvent(new Event("close"))');
    assert.equal(await page.eval('document.querySelectorAll(".candidate iframe").length'), 1);
    await page.click('[data-size="phone"]');
    assert.equal(await page.eval('document.querySelector(".candidate iframe").offsetWidth'), 390);
  });

  test("a site that refuses frames is a link, or its screenshot", async (t) => {
    const site = createServer((_, res) => res.writeHead(200, { "X-Frame-Options": "DENY" }).end("no frames"));
    await new Promise((r) => site.listen(0, "127.0.0.1", r));
    t.after(() => site.close());
    const src = `http://127.0.0.1:${site.address().port}/`;
    const { page } = await show(t, { items: [{ id: "link", src }, { id: "shot", src, screenshot: "p1.png" }] });
    assert.equal(await page.eval('document.querySelectorAll("iframe").length'), 0);
    assert.equal(await page.eval(`document.querySelector("${card(1)} a").getAttribute("rel")`), "noopener noreferrer");
    assert.equal(await page.eval(`document.querySelectorAll("${card(2)} .device img").length`), 1);
  });

  test("a hostile mockup can't read the token, vote, submit or take over", async (t) => {
    // The same page from a "dev server", which can tell us what it managed.
    const report = Promise.withResolvers();
    const dev = createServer((req, res) => {
      if (req.url.startsWith("/report?")) report.resolve(JSON.parse(decodeURIComponent(req.url.slice(8))));
      res.writeHead(200, { "Content-Type": "text/html" }).end(HOSTILE);
    });
    await new Promise((r) => dev.listen(0, "127.0.0.1", r));
    t.after(() => {
      dev.closeAllConnections();
      dev.close();
    });
    const { page, url, settled } = await show(t, { items: [{ id: "evil", src: `http://127.0.0.1:${dev.address().port}/` }, { id: "local", src: "evil.html" }] });
    const got = await report.promise;
    const token = new URL(url).pathname.slice(1);
    assert.doesNotMatch(JSON.stringify(got), new RegExp(token));
    assert.deepEqual(
      { ...got, ancestors: null },
      { parentUrl: "blocked", parentDom: "blocked", referrer: "", ancestors: null, popup: "blocked", read: "blocked", vote: "blocked", navigate: "blocked" },
    );
    // The local copy ran as well, on an origin of its own.
    const frames = await page.eval('[...document.querySelectorAll(".item:nth-child(2) iframe")].map((f) => new URL(f.src).hostname)');
    assert.match(frames[0], /^[0-9a-f]{32}\.localhost$/);
    assert.equal(await page.eval("location.href"), url);
    assert.equal(await page.eval('document.querySelector(".progress").textContent'), "0 of 2 voted");
    assert.doesNotMatch(await page.eval("fetch(location.href).then((r) => r.text())"), /"vote":"up"/);
    assert.equal(settled(), false);
  });
});
