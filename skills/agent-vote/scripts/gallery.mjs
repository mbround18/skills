// What the person votes on: checks the gallery an agent describes, finds the
// files it names, and works out how each mockup can be shown. Nothing here
// knows about HTTP serving or the page.

import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";

export class UsageError extends Error {
  name = "UsageError";
}

export const LIMITS = Object.freeze({ items: 200, title: 200, text: 5000, id: 500, options: 10, folderFiles: 5000 });
export const DEFAULT_ANSWERS = Object.freeze(["Yes", "No"]);

export const IMAGE_TYPES = Object.freeze({
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".svg": "image/svg+xml",
});
export const VIDEO_TYPES = Object.freeze({
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".ogv": "video/ogg",
});
const HTML = new Set([".html", ".htm"]);
const KINDS = ["image", "video", "mockup"];

const isUrl = (s) => /^https?:\/\//i.test(s);
const inside = (dir, file) => file === dir || file.startsWith(dir.endsWith(sep) ? dir : dir + sep);

function fields(o, where, allowed) {
  if (!o || typeof o !== "object" || Array.isArray(o)) throw new UsageError(`${where}: must be an object`);
  const unknown = Object.keys(o).filter((k) => !allowed.includes(k));
  if (unknown.length) throw new UsageError(`${where}: unknown field ${unknown.join(", ")} (${allowed.join(", ")})`);
}

function text(value, where, max) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new UsageError(`${where} must be a string`);
  const s = value.trim();
  if (s.length > max) throw new UsageError(`${where} is over ${max} characters`);
  return s || null;
}

/** A listed path as a real one, so a later symlink swap can be noticed. */
function locate(src, base, where) {
  const path = isAbsolute(src) ? src : resolve(base, src);
  try {
    const real = realpathSync(path);
    return { real, stat: statSync(real) };
  } catch (e) {
    throw new UsageError(`${where}: ${src}: ${e.code === "ENOENT" ? "no such file" : (e.code ?? e.message)}`);
  }
}

/** One listed picture or video. The link's target decides the type, not its name. */
function mediaFile(src, base, where, types, what) {
  const { real, stat } = locate(src, base, where);
  const type = types[extname(real).toLowerCase()];
  if (!stat.isFile() || !type) throw new UsageError(`${where}: ${src} isn't ${what} (${Object.keys(types).join(" ")})`);
  return { real, type };
}

/**
 * Every file of a mockup folder, as URL path → real path. The list is made
 * once, so a request can only ever pick from it. Dotfiles (.env, .git) and
 * node_modules stay out, and so does any link that leads outside the folder.
 */
export function listFolder(root, where = "mockup") {
  const files = new Map();
  const seen = new Set();
  const walk = (dir, prefix) => {
    const realDir = realpathSync(dir);
    if (seen.has(realDir)) return;
    seen.add(realDir);
    for (const name of readdirSync(dir)) {
      if (name.startsWith(".") || name === "node_modules") continue;
      let real;
      let stat;
      try {
        real = realpathSync(join(dir, name));
        stat = statSync(real);
      } catch {
        continue; // a dangling link
      }
      if (!inside(root, real)) continue;
      // A link to a hidden file is still a hidden file.
      if (relative(root, real).split(sep).some((p) => p.startsWith(".") || p === "node_modules")) continue;
      if (stat.isDirectory()) walk(join(dir, name), `${prefix}${name}/`);
      else if (stat.isFile()) files.set(`${prefix}${name}`, real);
      if (files.size > LIMITS.folderFiles) throw new UsageError(`${where}: the folder has over ${LIMITS.folderFiles} files; point at the built site instead`);
    }
  };
  walk(root, "/");
  return files;
}

/** Local files next to a single HTML page that it loads, by their tags. */
function neededFiles(real) {
  const html = readFileSync(real, "utf8");
  const found = new Set();
  for (const [, ref] of html.matchAll(/<(?:link|script|img|source|video|iframe)\b[^>]*?\s(?:src|href)\s*=\s*["']?([^"'\s>]+)/gi)) {
    if (/^([a-z][a-z0-9+.-]*:|\/\/|#)/i.test(ref)) continue;
    try {
      if (lstatSync(resolve(dirname(real), `./${decodeURI(ref.split(/[?#]/)[0])}`)).isFile()) found.add(ref);
    } catch {
      // Not on disk either way, so the folder wouldn't help.
    }
  }
  return [...found];
}

function mockup(o, base, where) {
  const shots = {};
  const shot = (src, size) => {
    if (typeof src !== "string" || !src) throw new UsageError(`${where}: screenshot must be a file name, or {"phone":…,"desktop":…}`);
    shots[size] = mediaFile(src, base, where, IMAGE_TYPES, "a picture");
  };
  if (typeof o.screenshot === "string") shot(o.screenshot, "desktop");
  else if (o.screenshot !== undefined) {
    fields(o.screenshot, `${where}: screenshot`, ["phone", "desktop"]);
    for (const [size, src] of Object.entries(o.screenshot)) shot(src, size);
  }

  const out = { url: null, files: null, entry: null, shots };
  if (o.entry !== undefined && (typeof o.entry !== "string" || !o.entry)) throw new UsageError(`${where}: entry must be a file name`);
  if (o.src === undefined) {
    if (!Object.keys(shots).length) throw new UsageError(`${where}: needs a src or a screenshot`);
    return out;
  }
  if (isUrl(o.src)) {
    let url;
    try {
      url = new URL(o.src);
    } catch {
      throw new UsageError(`${where}: ${o.src} isn't a valid URL`);
    }
    if (url.username || url.password) throw new UsageError(`${where}: leave the name and password out of the URL`);
    if (o.entry !== undefined) throw new UsageError(`${where}: entry goes with a folder, not a URL`);
    return { ...out, url: url.href };
  }
  const { real, stat } = locate(o.src, base, where);
  const ext = extname(real).toLowerCase();
  if (stat.isDirectory()) {
    const files = listFolder(real, where);
    const entry = `/${(o.entry ?? "index.html").replace(/^\.?\//, "")}`;
    if (!files.has(entry) || !HTML.has(extname(entry).toLowerCase())) {
      throw new UsageError(`${where}: ${o.src} has no page ${entry.slice(1)}${o.entry ? "" : ' (name one with "entry")'}`);
    }
    return { ...out, files, entry };
  }
  if (o.entry !== undefined) throw new UsageError(`${where}: entry goes with a folder`);
  if (stat.isFile() && HTML.has(ext)) {
    const needs = neededFiles(real);
    if (needs.length) {
      throw new UsageError(
        `${where}: ${o.src} loads ${needs.slice(0, 3).join(", ")}, and only listed files are shown. Give its folder as src and "entry":"${basename(real)}"`,
      );
    }
    return { ...out, files: new Map([["/index.html", real]]), entry: "/index.html" };
  }
  if (stat.isFile() && IMAGE_TYPES[ext]) {
    if (Object.keys(shots).length) throw new UsageError(`${where}: the src is already a screenshot; leave "screenshot" out`);
    return { ...out, shots: { desktop: { real, type: IMAGE_TYPES[ext] } } };
  }
  throw new UsageError(`${where}: ${o.src} isn't an HTML file, a folder, a URL or a screenshot`);
}

function kindOf(o, base, where) {
  if (o.kind !== undefined) {
    if (!KINDS.includes(o.kind)) throw new UsageError(`${where}: kind is ${KINDS.join(", ")}`);
    return o.kind;
  }
  if (o.src === undefined || o.screenshot !== undefined || o.entry !== undefined || isUrl(o.src)) return "mockup";
  const { real, stat } = locate(o.src, base, where);
  const ext = extname(real).toLowerCase();
  if (stat.isDirectory() || HTML.has(ext)) return "mockup";
  if (IMAGE_TYPES[ext]) return "image";
  if (VIDEO_TYPES[ext]) return "video";
  throw new UsageError(`${where}: ${o.src}: not a picture, a video or a mockup`);
}

const MEDIA_FIELDS = ["src", "kind", "title", "caption", "screenshot", "entry"];

function media(raw, base, where, allowed) {
  const o = typeof raw === "string" ? { src: raw } : raw;
  fields(o, where, allowed);
  if (o.src !== undefined && (typeof o.src !== "string" || !o.src.trim())) throw new UsageError(`${where}: src must be a file, a folder or a URL`);
  const kind = kindOf(o, base, where);
  const out = {
    kind,
    title: text(o.title, `${where}: title`, LIMITS.title),
    caption: text(o.caption, `${where}: caption`, LIMITS.text),
  };
  if (kind === "mockup") return { ...out, mockup: mockup(o, base, where) };
  if (o.screenshot !== undefined || o.entry !== undefined) throw new UsageError(`${where}: screenshot and entry go with a mockup`);
  if (o.src === undefined) throw new UsageError(`${where}: needs a src`);
  if (isUrl(o.src)) throw new UsageError(`${where}: pictures and videos must be local files`);
  const file = kind === "image" ? mediaFile(o.src, base, where, IMAGE_TYPES, "a picture") : mediaFile(o.src, base, where, VIDEO_TYPES, "a video");
  return { ...out, file };
}

/** Checks a gallery description. Paths in it are relative to `base`. */
export function parseGallery(raw, base) {
  fields(raw, "gallery", ["title", "description", "items", "groups", "question"]);
  const title = text(raw.title, "title", LIMITS.title);
  if (!title) throw new UsageError("the gallery needs a title");
  if ((raw.items === undefined) === (raw.groups === undefined)) throw new UsageError("give items or groups, one of the two");
  const rawGroups = raw.groups ?? [{ items: raw.items }];
  if (!Array.isArray(rawGroups) || rawGroups.length === 0) throw new UsageError("groups must be a list with at least one group");

  const ids = new Set();
  const groupIds = new Set();
  const groups = rawGroups.map((g, gi) => {
    const where = raw.groups ? `group ${gi + 1}` : "gallery";
    fields(g, where, ["id", "title", "description", "reference", "items"]);
    if (!Array.isArray(g.items) || g.items.length === 0) throw new UsageError(`${where}: items must be a list with at least one item`);
    const groupTitle = text(g.title, `${where}: title`, LIMITS.title);
    const id = raw.groups ? (text(g.id, `${where}: id`, LIMITS.id) ?? groupTitle ?? `group-${gi + 1}`) : null;
    if (groupIds.has(id)) throw new UsageError(`${where}: another group is already called "${id}"; give each an id`);
    groupIds.add(id);
    const refs = g.reference === undefined ? [] : Array.isArray(g.reference) ? g.reference : [g.reference];
    return {
      id,
      title: groupTitle,
      description: text(g.description, `${where}: description`, LIMITS.text),
      reference: refs.map((r, i) => media(r, base, `${where}, reference ${i + 1}`, MEDIA_FIELDS)),
      items: g.items.map((r, i) => {
        const at = `${raw.groups ? `${where}, ` : ""}item ${i + 1}`;
        const item = media(r, base, at, ["id", ...MEDIA_FIELDS]);
        const src = typeof r === "string" ? r : r.src;
        const itemId = text(r.id, `${at}: id`, LIMITS.id) ?? src;
        if (!itemId) throw new UsageError(`${at}: needs an id`);
        if (ids.has(itemId)) throw new UsageError(`${at}: "${itemId}" is listed twice; give each its own id`);
        ids.add(itemId);
        return { id: itemId, ...item, title: item.title ?? (src && !isUrl(src) ? basename(src) : itemId) };
      }),
    };
  });
  if (ids.size > LIMITS.items) throw new UsageError(`at most ${LIMITS.items} items`);

  let question = null;
  if (raw.question !== undefined && raw.question !== null) {
    const q = typeof raw.question === "string" ? { text: raw.question } : raw.question;
    fields(q, "question", ["text", "options"]);
    const qText = text(q.text, "question: text", LIMITS.title);
    if (!qText) throw new UsageError("question: needs a text");
    const options = q.options ?? DEFAULT_ANSWERS;
    if (!Array.isArray(options) || options.length < 2 || options.length > LIMITS.options || options.some((o) => typeof o !== "string" || !o.trim())) {
      throw new UsageError(`question: options must be 2 to ${LIMITS.options} labels`);
    }
    const labels = options.map((o) => o.trim());
    if (new Set(labels.map((l) => l.toLowerCase())).size !== labels.length) throw new UsageError("question: two options have the same label");
    if (labels.some((l) => l.length > LIMITS.title)) throw new UsageError(`question: an option is over ${LIMITS.title} characters`);
    question = { text: qText, options: labels };
  }
  return { title, description: text(raw.description, "description", LIMITS.text), groups, question };
}

/** Whether a site's own headers let another page on 127.0.0.1 frame it. */
export function allowsFraming(headers) {
  const policies = (headers.get("content-security-policy") ?? "")
    .split(",")
    .map((p) => p.split(";").map((d) => d.trim().split(/\s+/)).find(([name]) => name.toLowerCase() === "frame-ancestors"))
    .filter(Boolean);
  if (policies.length > 0) {
    // frame-ancestors, where present, replaces X-Frame-Options.
    return policies.every(([, ...sources]) => sources.some((s) => /^(\*|http:|(http:\/\/)?(\*|127\.0\.0\.1:\*))$/i.test(s)));
  }
  return !(headers.get("x-frame-options") ?? "").split(",").some((v) => /^(deny|sameorigin)$/i.test(v.trim()));
}

/**
 * Asks each mockup URL whether it can be framed. A browser doesn't tell a
 * page that a frame was refused, so this is the only way to offer the
 * fallback instead of an empty box. Sets `frame` (a URL or null) and `why`.
 */
export async function probeMockups(gallery, { timeoutMs = 5000, fetchUrl = fetch } = {}) {
  const all = gallery.groups.flatMap((g) => [...g.reference, ...g.items]).filter((m) => m.mockup?.url);
  await Promise.all(
    all.map(async ({ mockup: m }) => {
      try {
        const res = await fetchUrl(m.url, { redirect: "follow", signal: AbortSignal.timeout(timeoutMs) });
        await res.body?.cancel();
        if (!allowsFraming(res.headers)) {
          m.why = "refused";
          return;
        }
        const final = new URL(res.url || m.url);
        final.hash ||= new URL(m.url).hash;
        m.frame = final.href;
      } catch {
        m.why = "unreachable";
      }
    }),
  );
  return gallery;
}
