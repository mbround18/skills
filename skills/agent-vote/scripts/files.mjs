// Sends one listed file, with byte ranges so a video can be seeked.

import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { extname } from "node:path";
import { pipeline } from "node:stream/promises";

import { IMAGE_TYPES, VIDEO_TYPES } from "./gallery.mjs";

const TYPES = {
  ...IMAGE_TYPES,
  ...VIDEO_TYPES,
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json",
  ".map": "application/json",
  ".webmanifest": "application/manifest+json",
  ".wasm": "application/wasm",
  ".txt": "text/plain; charset=utf-8",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
};
export const typeOf = (path) => TYPES[extname(path).toLowerCase()] ?? "application/octet-stream";

/**
 * One `Range: bytes=…` against a size: { start, end }, null to send it all
 * (no range, or one we don't do), or "unsatisfiable".
 */
export function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header ?? "");
  if (!m || (!m[1] && !m[2])) return null;
  if (!m[1]) {
    const n = Number(m[2]);
    return n === 0 || size === 0 ? "unsatisfiable" : { start: Math.max(0, size - n), end: size - 1 };
  }
  const start = Number(m[1]);
  const end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  if (m[2] && Number(m[2]) < start) return null;
  return start >= size ? "unsatisfiable" : { start, end };
}

/**
 * Sends `real`, a path resolved when the gallery was read. If anything on
 * that path has become a link since then, it's refused: the path must still
 * be its own real path.
 */
export async function sendFile(req, res, real, headers) {
  let fh;
  try {
    fh = await open(real, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const stat = await fh.stat();
    if (!stat.isFile() || (await realpath(real)) !== real) throw new Error("not the listed file");
    const range = parseRange(req.headers.range, stat.size);
    if (range === "unsatisfiable") {
      res.writeHead(416, { ...headers, "Content-Range": `bytes */${stat.size}` });
      return void res.end();
    }
    const { start, end } = range ?? { start: 0, end: stat.size - 1 };
    res.writeHead(range ? 206 : 200, {
      ...headers,
      "Accept-Ranges": "bytes",
      "Content-Length": end - start + 1,
      ...(range ? { "Content-Range": `bytes ${start}-${end}/${stat.size}` } : {}),
    });
    if (req.method === "HEAD" || stat.size === 0) return void res.end();
    await pipeline(fh.createReadStream({ start, end, autoClose: false }), res);
  } catch {
    // A player drops connections all the time while seeking; that's normal.
    if (res.headersSent) return void res.destroy();
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
    res.end("Not found");
  } finally {
    await fh?.close().catch(() => {});
  }
}
