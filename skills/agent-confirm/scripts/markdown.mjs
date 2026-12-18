// A small, safe Markdown subset for the question's description. Everything
// is HTML-escaped first; the only tags that come out are the ones built
// here, and links are http(s) only. No raw HTML passes through.

/** Escapes text for HTML element content and quoted attribute values. */
export function esc(s) {
  return String(s)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

// Placeholders for finished HTML, so emphasis never reaches inside a code
// span or a link's href. NUL can't appear in what we render: it's stripped.
const HOLD = "\u0000";

function emphasis(s) {
  return s
    .replace(/\*\*([^*\n]+?)\*\*/g, "<strong>$1</strong>")
    .replace(/__([^_\n]+?)__/g, "<strong>$1</strong>")
    .replace(/(^|[^\w*])\*([^*\s][^*\n]*?)\*(?![\w*])/g, "$1<em>$2</em>")
    .replace(/(^|[^\w])_([^_\s][^_\n]*?)_(?!\w)/g, "$1<em>$2</em>");
}

/** One line of inline Markdown: `code`, **bold**, *italic*, [text](https://…). */
export function inline(text, { links = true } = {}) {
  const held = [];
  const hold = (html) => `${HOLD}${held.push(html) - 1}${HOLD}`;
  let s = String(text).replaceAll(HOLD, "");
  s = s.replace(/`([^`\n]+)`/g, (_, code) => hold(`<code>${esc(code)}</code>`));
  if (links) {
    s = s.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s()<>"']+)\)/g, (_, label, url) =>
      hold(`<a href="${esc(url)}" rel="noopener noreferrer" target="_blank">${inline(label, { links: false })}</a>`),
    );
  }
  // Escape what's left, then mark it up; escaping first means the markup
  // regexes only ever see text, never a tag someone typed.
  s = s
    .split(HOLD)
    .map((part, i) => (i % 2 === 1 ? part : emphasis(esc(part))))
    .join(HOLD);
  return s.replace(new RegExp(`${HOLD}(\\d+)${HOLD}`, "g"), (_, n) => held[Number(n)]);
}

/**
 * Block Markdown: paragraphs (single line breaks kept), # headings (one
 * level below the page's h1), - and 1. lists, > quotes and ``` fences.
 */
export function renderMarkdown(src) {
  const lines = String(src).replace(/\r\n?/g, "\n").split("\n");
  const out = [];
  let para = [];
  let list = null;
  let quote = [];

  const flushPara = () => {
    if (para.length) out.push(`<p>${para.map((l) => inline(l)).join("<br>\n")}</p>`);
    para = [];
  };
  const flushList = () => {
    if (list) out.push(`<${list.tag}>${list.items.map((i) => `<li>${inline(i)}</li>`).join("")}</${list.tag}>`);
    list = null;
  };
  const flushQuote = () => {
    if (quote.length) out.push(`<blockquote><p>${quote.map((l) => inline(l)).join("<br>\n")}</p></blockquote>`);
    quote = [];
  };
  const flush = () => {
    flushPara();
    flushList();
    flushQuote();
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*```/.test(line)) {
      flush();
      const code = [];
      for (i++; i < lines.length && !/^\s*```/.test(lines[i]); i++) code.push(lines[i]);
      out.push(`<pre><code>${esc(code.join("\n"))}</code></pre>`);
      continue;
    }
    if (!line.trim()) {
      flush();
      continue;
    }
    const heading = line.match(/^(#{1,3})\s+(.*)$/);
    if (heading) {
      flush();
      const level = heading[1].length + 1;
      out.push(`<h${level}>${inline(heading[2])}</h${level}>`);
      continue;
    }
    const bullet = line.match(/^\s*[-*+]\s+(.*)$/);
    const numbered = line.match(/^\s*\d+[.)]\s+(.*)$/);
    if (bullet || numbered) {
      flushPara();
      flushQuote();
      const tag = bullet ? "ul" : "ol";
      if (list && list.tag !== tag) flushList();
      list ??= { tag, items: [] };
      list.items.push((bullet ?? numbered)[1]);
      continue;
    }
    const q = line.match(/^\s*>\s?(.*)$/);
    if (q) {
      flushPara();
      flushList();
      quote.push(q[1]);
      continue;
    }
    if (list && /^\s{2,}\S/.test(line)) {
      // A continuation line of the last list item.
      list.items[list.items.length - 1] += ` ${line.trim()}`;
      continue;
    }
    flushList();
    flushQuote();
    para.push(line);
  }
  flush();
  return out.join("\n");
}

/** Plain text: escaped, line breaks kept by CSS (white-space: pre-wrap). */
export function renderPlain(src) {
  return `<p class="plain">${esc(String(src).replace(/\r\n?/g, "\n"))}</p>`;
}
