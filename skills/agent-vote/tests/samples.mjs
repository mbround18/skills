// Small pictures the tests make for themselves.

import { deflateSync, crc32 } from "node:zlib";

/** A plain PNG: a figure in one colour on another. */
export function png(width, height, [r, g, b], [br, bg, bb] = [235, 232, 225]) {
  const rows = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const dx = x / width - 0.5;
      const dy = y / height;
      const body = dx ** 2 + ((dy - 0.3) * height / width) ** 2 < 0.03 || (dy > 0.45 && dy < 0.92 && Math.abs(dx) < 0.1 + dy * 0.16);
      rows.set(body ? [r, g, b] : [br, bg, bb], y * (width * 3 + 1) + 1 + x * 3);
    }
  }
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), chunk("IHDR", head), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}
