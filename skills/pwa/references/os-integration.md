# OS integration: features installed apps can use

Use each only where it serves the user, always behind feature detection,
and expect partial support (most are Chromium-first; several are
desktop-only). They take effect only once the app is installed.

| Feature | How | Support notes | Good for |
|---|---|---|---|
| **Standalone window** | `display: "standalone"`; style with `@media (display-mode: standalone)` | Broad | Every app. Display mode ≠ "installed"; there's no reliable cross-browser installed check |
| **Install button (Web Install API)** | The `<install>` element (a button the browser draws; no script), or `navigator.install()` called straight from a click handler. Feature-detect (`"install" in navigator`) and check MDN for the current signature; with no arguments it installs the current page's app and needs the manifest's `id`. Installing a *different* app asks the user's permission | On by default in Chrome and Edge 158+ on Windows, macOS, Linux and ChromeOS; Android planned, not shipped. Users always confirm; admins can turn it off by policy | Explaining *why* to install, at a moment that makes sense |
| **Install button (fallback)** | `beforeinstallprompt` → `preventDefault()`, keep the event, call `prompt()` once on click; hide on `appinstalled`. Use only where the Web Install API is missing | Chromium only, and only after the user has clicked or tapped and spent about 30 s on the page | The same, on older Chromium and Android |
| **Install hints elsewhere** | A short note, shown only where no install button can work and not already `standalone` | iOS/iPadOS Safari: Share → Add to Home Screen. macOS Safari: File → Add to Dock. Firefox on Windows: "Add tab to taskbar" | Telling people how, without a button that can't work |
| **Detect native counterpart** | `related_applications` + `navigator.getInstalledRelatedApps()` | Chromium (mostly Android) | Not pushing a PWA install on someone who has the native app |
| **App shortcuts** | `shortcuts: [{name, short_name, url, icons}]` | Chromium desktop/Android (right-click or long-press the icon); macOS Safari 17.4+ Dock apps (Dock menu and File menu) | 2–4 most frequent tasks |
| **App badge** | `navigator.setAppBadge(n)` / `clearAppBadge()`, also from the worker | Windows/macOS via Chrome/Edge; macOS Safari "Add to Dock" apps and iOS 16.4+ home-screen apps, both once notifications are allowed; not Linux | Unread counts — keep them exact and clear them |
| **Notifications / Push** | Push API + `registration.showNotification()` | Needs permission. iOS: home-screen apps only. Safari also has **Declarative Web Push** (iOS/iPadOS 18.4+ home-screen apps, Safari 18.5+ on macOS): the push payload describes the notification itself, so no service worker has to wake up | Things that can't wait until next launch |
| **Share from the app** | `navigator.share({title, text, url, files})` | Broad on mobile; feature-detect | Sharing content out |
| **Receive shares** | `share_target: {action, method, enctype, params}` | Chromium Android/ChromeOS | Apps that accept links, text or files |
| **Open files** | `file_handlers: [{action, accept}]` + `window.launchQueue` | Chromium desktop | Editors and viewers |
| **Handle links** | `protocol_handlers: [{protocol: "web+thing", url}]` | Chromium desktop | `mailto`-style custom schemes |
| **Launch behaviour** | `launch_handler.client_mode` | Chromium | Single-window apps |
| **Title bar** | `display_override: ["window-controls-overlay"]` | Chromium desktop | Dense desktop apps |
| **Note taking** | `note_taking.new_note_url` | ChromeOS | Notes apps |
| **Multiple origins as one app** | `scope_extensions: [{"type": "origin", "origin": "https://other.example"}]`; each listed origin opts in by serving `/.well-known/web-app-origin-association` | Chrome 138+ desktop | Apps split across origins |

Rule of thumb: tier-3 "robust" doesn't mean "all of these". Ship the
two or three that match what the app is for, done well.
