import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { esc, inline, renderMarkdown, renderPlain } from "../scripts/markdown.mjs";

describe("esc", () => {
  it("escapes the five HTML specials", () => {
    assert.equal(esc(`<a href="x">'&'</a>`), "&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;");
  });
});

describe("inline", () => {
  it("marks up code, bold, italic and links", () => {
    assert.equal(inline("run `rm -rf <dir>` **now**, *maybe*"), "run <code>rm -rf &lt;dir&gt;</code> <strong>now</strong>, <em>maybe</em>");
    assert.equal(
      inline("see [the PR](https://example.com/a_b?x=1&y=2)"),
      'see <a href="https://example.com/a_b?x=1&amp;y=2" rel="noopener noreferrer" target="_blank">the PR</a>',
    );
  });
  it("never lets HTML through", () => {
    for (const evil of ["<script>alert(1)</script>", "<img src=x onerror=alert(1)>", '"><svg onload=alert(1)>', "**<b>x</b>**"]) {
      const out = inline(evil);
      assert.ok(!/<(script|img|svg|b)\b/i.test(out), out);
    }
  });
  it("only links http(s), and can't break out of the href", () => {
    assert.ok(!inline("[x](javascript:alert(1))").includes("<a"));
    assert.ok(!inline("[x](data:text/html,hi)").includes("<a"));
    const out = inline('[x](https://a.example/"onmouseover="alert(1))');
    assert.ok(!out.includes('"onmouseover'), out);
  });
  it("leaves emphasis out of code spans and hrefs", () => {
    assert.equal(inline("`a*b*c`"), "<code>a*b*c</code>");
    assert.match(inline("[go](https://x.example/*a*/)"), /href="https:\/\/x\.example\/\*a\*\/"/);
  });
  it("drops NUL so placeholders can't be forged", () => {
    assert.equal(inline("\u00000\u0000"), "0");
  });
});

describe("renderMarkdown", () => {
  it("renders paragraphs, headings, lists, quotes and fences", () => {
    const html = renderMarkdown("# Plan\nline one\nline two\n\n- a\n- b\n\n1. x\n2. y\n\n> careful\n\n```\n<raw> & co\n```");
    assert.match(html, /<h2>Plan<\/h2>/);
    assert.match(html, /<p>line one<br>\nline two<\/p>/);
    assert.match(html, /<ul><li>a<\/li><li>b<\/li><\/ul>/);
    assert.match(html, /<ol><li>x<\/li><li>y<\/li><\/ol>/);
    assert.match(html, /<blockquote><p>careful<\/p><\/blockquote>/);
    assert.match(html, /<pre><code>&lt;raw&gt; &amp; co<\/code><\/pre>/);
  });
  it("escapes raw HTML blocks", () => {
    const html = renderMarkdown("<div onclick=x>hi</div>\n\n<script>alert(1)</script>");
    assert.ok(!html.includes("<div") && !html.includes("<script"));
  });
});

describe("renderPlain", () => {
  it("escapes and keeps the text as typed", () => {
    assert.equal(renderPlain("**not bold** <b>\nnext"), '<p class="plain">**not bold** &lt;b&gt;\nnext</p>');
  });
});
