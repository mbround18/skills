// Brings a window to the front on COSMIC, by title. Wayland has no generic
// command for this, so it speaks the few messages needed straight to the
// compositor: list windows (ext_foreign_toplevel_list_v1), then activate one
// (zcosmic_toplevel_manager_v1). Elsewhere it reports that it can't.

import { connect } from "node:net";
import { isAbsolute, join } from "node:path";

/** One Wayland request: object id, opcode, then uint32 or string arguments. */
export function encode(id, opcode, ...args) {
  const parts = args.map((a) => {
    if (typeof a === "string") {
      const len = Buffer.byteLength(a) + 1;
      const b = Buffer.alloc(4 + ((len + 3) & ~3));
      b.writeUInt32LE(len, 0);
      b.write(a, 4);
      return b;
    }
    const b = Buffer.alloc(4);
    b.writeUInt32LE(a, 0);
    return b;
  });
  const size = 8 + parts.reduce((n, p) => n + p.length, 0);
  const head = Buffer.alloc(8);
  head.writeUInt32LE(id, 0);
  head.writeUInt32LE(((size << 16) | opcode) >>> 0, 4);
  return Buffer.concat([head, ...parts]);
}

/** Splits complete events off the front of `buf`. */
export function decode(buf) {
  const events = [];
  while (buf.length >= 8) {
    const word = buf.readUInt32LE(4);
    const size = word >>> 16;
    if (size < 8 || buf.length < size) break;
    events.push({ id: buf.readUInt32LE(0), opcode: word & 0xffff, body: buf.subarray(8, size) });
    buf = buf.subarray(size);
  }
  return { events, rest: buf };
}

export function readString(body, at = 0) {
  return body.subarray(at + 4, at + 4 + body.readUInt32LE(at) - 1).toString("utf8");
}

/**
 * Whether a window title is the session's: Claude Code titles its terminal
 * "<status glyph> <name>", and some terminals append " — <App name>".
 */
export function titleMatches(title, name) {
  const bare = title.replace(/^[^\p{L}\p{N}/]+/u, "");
  return bare === name || bare.startsWith(`${name} — `) || bare.startsWith(`${name} - `);
}

function socketPath(env) {
  const display = env.WAYLAND_DISPLAY;
  if (!display) return undefined;
  return isAbsolute(display) ? display : env.XDG_RUNTIME_DIR && join(env.XDG_RUNTIME_DIR, display);
}

const REGISTRY = 2, GLOBALS_DONE = 3, LIST = 4, INFO = 5, MANAGER = 6, SEAT = 7, LISTED = 8, TARGET = 9, SENT = 10;

/** Activates the first window titled for one of `names`. Resolves to { ok, reason }; never rejects. */
export function focusWindow(names, { env = process.env, timeout = 3000 } = {}) {
  const path = socketPath(env);
  if (!path) return Promise.resolve({ ok: false, reason: "not a Wayland desktop" });
  return new Promise((resolve) => {
    const socket = connect(path);
    const globals = new Map();
    const titles = new Map();
    let buf = Buffer.alloc(0);
    const finish = (ok, reason) => {
      clearTimeout(timer);
      socket.destroy();
      resolve({ ok, reason });
    };
    const timer = setTimeout(() => finish(false, "the compositor didn't answer"), timeout);
    const send = (...a) => socket.write(encode(...a));
    const bind = (iface, max, id) => {
      const g = globals.get(iface);
      send(REGISTRY, 0, g.name, iface, Math.min(g.version, max), id);
    };

    const onEvent = ({ id, opcode, body }) => {
      if (id === 1 && opcode === 0) return finish(false, `compositor error: ${readString(body, 8)}`);
      if (id === REGISTRY && opcode === 0) {
        const iface = readString(body, 4);
        globals.set(iface, { name: body.readUInt32LE(0), version: body.readUInt32LE(body.length - 4) });
      } else if (id === GLOBALS_DONE) {
        const needed = ["ext_foreign_toplevel_list_v1", "zcosmic_toplevel_info_v1", "zcosmic_toplevel_manager_v1", "wl_seat"];
        if (!needed.every((n) => globals.has(n)) || globals.get(needed[1]).version < 2)
          return finish(false, "this desktop doesn't let programs raise windows");
        bind(needed[0], 1, LIST);
        bind(needed[1], 2, INFO);
        bind(needed[2], 1, MANAGER);
        bind(needed[3], 1, SEAT);
        send(1, 0, LISTED);
      } else if (id === LIST && opcode === 0) titles.set(body.readUInt32LE(0), "");
      else if (titles.has(id) && opcode === 2) titles.set(id, readString(body));
      else if (id === LISTED) {
        const hit = [...titles].find(([, title]) => names.some((n) => titleMatches(title, n)));
        if (!hit) return finish(false, "no window has the session's title");
        send(INFO, 1, TARGET, hit[0]);
        send(MANAGER, 2, TARGET, SEAT);
        send(1, 0, SENT);
      } else if (id === SENT) finish(true);
    };

    socket.on("connect", () => {
      send(1, 1, REGISTRY);
      send(1, 0, GLOBALS_DONE);
    });
    socket.on("data", (d) => {
      const { events, rest } = decode(Buffer.concat([buf, d]));
      buf = rest;
      for (const e of events) if (!socket.destroyed) onEvent(e);
    });
    socket.on("error", (e) => finish(false, e.message));
    socket.on("close", () => finish(false, "the compositor closed the connection"));
  });
}
