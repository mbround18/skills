import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { allowsFraming, parseGallery, probeMockups, UsageError } from "../scripts/gallery.mjs";

const dir = realpathSync(mkdtempSync(join(tmpdir(), "agent-vote-gallery-")));
after(() => rmSync(dir, { recursive: true, force: true }));
const put = (path, content = "x") => {
  mkdirSync(join(dir, path, ".."), { recursive: true });
  writeFileSync(join(dir, path), content);
};
for (const f of ["a.png", "b.jpg", "clip.webm", "notes.txt", ".env", "secret.png"]) put(f);
put("site/index.html", "<h1>hi</h1>");
put("site/css/a.css");
put("site/.env");
put("site/node_modules/x/index.js");
symlinkSync(join(dir, "secret.png"), join(dir, "site/out.png"));
symlinkSync(join(dir, "site/.env"), join(dir, "site/env.txt"));
symlinkSync(join(dir, "site"), join(dir, "site/loop"));
put("one.html", "<h1>alone</h1>");
put("two.html", '<link rel="stylesheet" href="site/css/a.css">');

const parse = (g) => parseGallery({ title: "T", ...g }, dir);
const items = (...list) => parse({ items: list }).groups[0].items;
const refuses = (g, words) => assert.throws(() => parse(g), (e) => e instanceof UsageError && words.test(e.message));

test("kinds come from what the source is", () => {
  assert.deepEqual(items("a.png", "clip.webm", "site", "one.html", "https://example.test/x").map((i) => i.kind), ["image", "video", "mockup", "mockup", "mockup"]);
  const [shot] = items({ src: "a.png", kind: "mockup" });
  assert.equal(shot.mockup.shots.desktop.type, "image/png");
});

test("ids default to the source as written, and must be unique", () => {
  assert.deepEqual(items("a.png", { id: "bee", src: "b.jpg", title: "Bee" }).map((i) => [i.id, i.title]), [["a.png", "a.png"], ["bee", "Bee"]]);
  refuses({ items: ["a.png", "a.png"] }, /listed twice/);
  refuses({ groups: [{ title: "G", items: ["a.png"] }, { title: "G", items: ["b.jpg"] }] }, /already called/);
});

test("groups keep their references, and one reference needs no list", () => {
  const [g] = parse({ groups: [{ id: "g", reference: "b.jpg", items: ["a.png"] }] }).groups;
  assert.equal(g.reference[0].file.real, join(dir, "b.jpg"));
});

test("the question defaults to Yes and No", () => {
  assert.deepEqual(parse({ items: ["a.png"], question: "Go on?" }).question, { text: "Go on?", options: ["Yes", "No"] });
  refuses({ items: ["a.png"], question: { text: "Q", options: ["Yes", "yes"] } }, /same label/);
});

test("mistakes are named", () => {
  refuses({ items: [] }, /at least one/);
  refuses({ items: ["gone.png"] }, /no such file/);
  refuses({ items: ["notes.txt"] }, /not a picture/);
  refuses({ items: [{ src: "a.png", titel: "x" }] }, /unknown field titel/);
  refuses({ items: ["a.png"], groups: [] }, /one of the two/);
  refuses({ items: [{ src: "https://x.test/a.png", kind: "image" }] }, /must be local/);
  refuses({ items: ["https://me:pw@x.test/"] }, /password/);
  refuses({ items: ["two.html"] }, /Give its folder/);
  refuses({ items: [{ src: "site", entry: "../one.html" }] }, /no page/);
});

test("a mockup folder leaves out hidden files, node_modules and links that lead out", () => {
  const [site] = items("site");
  assert.deepEqual([...site.mockup.files.keys()].sort(), ["/css/a.css", "/index.html"]);
});

test("whether a site can be framed is read from its headers", () => {
  const allowed = (h) => allowsFraming(new Headers(h));
  assert.equal(allowed({}), true);
  assert.equal(allowed({ "x-frame-options": "DENY" }), false);
  assert.equal(allowed({ "x-frame-options": "SAMEORIGIN" }), false);
  assert.equal(allowed({ "content-security-policy": "default-src 'self'; frame-ancestors 'none'" }), false);
  assert.equal(allowed({ "content-security-policy": "frame-ancestors 'self' https://x.test" }), false);
  assert.equal(allowed({ "content-security-policy": "frame-ancestors *", "x-frame-options": "DENY" }), true);
});

test("a site that refuses frames or doesn't answer falls back", async () => {
  const g = parse({ items: ["https://ok.test/", "https://no.test/", "https://gone.test/"] });
  await probeMockups(g, {
    fetchUrl: async (url) => {
      if (url.includes("gone")) throw new Error("no answer");
      return new Response("", { headers: url.includes("no.") ? { "x-frame-options": "DENY" } : {} });
    },
  });
  assert.deepEqual(g.groups[0].items.map(({ mockup: m }) => m.frame ?? m.why), ["https://ok.test/", "refused", "unreachable"]);
});
