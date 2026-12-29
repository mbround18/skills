// A real Chrome or Chromium for the tests, driven over the DevTools protocol
// with Node's own WebSocket, so there's no browser package to install.
// `findBrowser()` is null where there is none, and those tests are skipped.

import { spawn } from "node:child_process";
import { accessSync, constants, existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";

export function findBrowser() {
  if (process.env.CHROME_BIN) return process.env.CHROME_BIN;
  for (const name of ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"]) {
    for (const dir of (process.env.PATH ?? "").split(delimiter)) {
      try {
        accessSync(join(dir, name), constants.X_OK);
        return join(dir, name);
      } catch {
        // not here
      }
    }
  }
  const cache = join(homedir(), ".cache/ms-playwright");
  if (!existsSync(cache)) return null;
  const found = readdirSync(cache)
    .filter((d) => /^chromium-\d+$/.test(d))
    .flatMap((d) => ["chrome-linux64/chrome", "chrome-linux/chrome"].map((p) => join(cache, d, p)))
    .filter(existsSync);
  return found.at(-1) ?? null;
}

export async function launchBrowser(bin = findBrowser()) {
  const profile = mkdtempSync(join(tmpdir(), "agent-vote-browser-"));
  const child = spawn(bin, ["--headless=new", "--no-sandbox", "--disable-gpu", "--no-first-run", "--mute-audio", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
  const exited = new Promise((r) => child.once("exit", r));
  const endpoint = await new Promise((resolve, reject) => {
    let err = "";
    child.stderr.on("data", (c) => {
      err += c;
      const m = err.match(/DevTools listening on (ws:\S+)/);
      if (m) resolve(m[1]);
    });
    child.once("exit", () => reject(new Error(`browser exited: ${err.slice(-500)}`)));
  });
  const ws = new WebSocket(endpoint);
  await new Promise((r, j) => ((ws.onopen = r), (ws.onerror = j)));
  let id = 0;
  const waiting = new Map();
  const listeners = new Set();
  ws.onmessage = ({ data }) => {
    const m = JSON.parse(data);
    if (!m.id) return listeners.forEach((l) => l(m));
    const { resolve, reject } = waiting.get(m.id);
    waiting.delete(m.id);
    if (m.error) reject(new Error(m.error.message));
    else resolve(m.result);
  };
  const call = (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
      waiting.set(++id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params, sessionId }));
    });

  async function open(url, { width = 1280, height = 800, mobile = false, dark = false } = {}) {
    const { targetId } = await call("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await call("Target.attachToTarget", { targetId, flatten: true });
    const send = (method, params) => call(method, params, sessionId);
    const problems = [];
    listeners.add((m) => {
      if (m.sessionId !== sessionId) return;
      if (m.method === "Runtime.exceptionThrown") problems.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
      if (m.method === "Log.entryAdded" && m.params.entry.level === "error") problems.push(m.params.entry.text);
    });
    await send("Page.enable");
    await send("Runtime.enable");
    await send("Log.enable");
    await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile });
    if (mobile) await send("Emulation.setTouchEmulationEnabled", { enabled: true });
    await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: dark ? "dark" : "light" }] });

    const page = {
      problems,
      send,
      async eval(expression) {
        const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, userGesture: true });
        if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
        return r.result.value;
      },
      async until(expression, what = expression, ms = 8000) {
        const end = Date.now() + ms;
        for (;;) {
          const value = await page.eval(expression).catch(() => null);
          if (value) return value;
          if (Date.now() > end) throw new Error(`waited ${ms} ms for: ${what}`);
          await new Promise((r) => setTimeout(r, 40));
        }
      },
      async goto(to) {
        await send("Page.navigate", { url: to });
        await page.until(`location.href === ${JSON.stringify(to)} && document.readyState === "complete"`);
      },
      async reload() {
        await page.eval("window.old = true");
        await send("Page.reload");
        await page.until('!window.old && document.readyState === "complete"', "the reload");
      },
      /** A real click, so whatever lies on top gets it. */
      async click(selector) {
        const at = await page.until(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); if (!e) return null; e.scrollIntoView({ block: "center" }); const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`, selector);
        for (const type of ["mousePressed", "mouseReleased"]) await send("Input.dispatchMouseEvent", { type, ...at, button: "left", clickCount: 1 });
      },
      async key(key) {
        const text = key === "Enter" ? "\r" : key.length === 1 ? key : undefined;
        const code = { Enter: 13, Escape: 27, ArrowRight: 39, ArrowLeft: 37 }[key] ?? key.toUpperCase().charCodeAt(0);
        await send("Input.dispatchKeyEvent", { type: text ? "keyDown" : "rawKeyDown", key, text, windowsVirtualKeyCode: code });
        await send("Input.dispatchKeyEvent", { type: "keyUp", key, windowsVirtualKeyCode: code });
      },
      type: (text) => send("Input.insertText", { text }),
      async screenshot({ full = false } = {}) {
        const { data } = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: full });
        return Buffer.from(data, "base64");
      },
      close: () => call("Target.closeTarget", { targetId }),
    };
    if (url) await page.goto(url);
    return page;
  }

  return {
    open,
    async close() {
      ws.close();
      child.kill();
      await exited;
      rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
}
