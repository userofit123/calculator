// The Calculator desktop app: the built web app (apps/web/dist) shown in a window, straight from files inside the app.
// No server, no account, nothing loaded from the internet: the pages come through the app:// scheme below. The page's
// only outside requests are the optional currency-rate refreshes (public central-bank rate files, allowed below); the
// optional update check (Settings → App & updates) is made here in the main process, in its own sessions, never by the page.
import { app, BrowserWindow, Menu, Notification, ipcMain, nativeTheme, protocol, session, shell, screen } from "electron";
import { autoUpdater } from "electron-updater";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const SCHEME = "app";
const HOST = "calculator";
const ORIGIN = `${SCHEME}://${HOST}`;
// the one outside address the page may reach (packages/core/src/currency.ts, ECB_RATES_URL)
const ECB = "https://data-api.ecb.europa.eu";
// the central banks it reads for currencies the ECB doesn't quote (packages/core/src/central-banks.ts)
const BANKS = ["https://bank.gov.ua", "https://api.bcra.gob.ar"];
const WEB = app.isPackaged ? path.join(process.resourcesPath, "web") : path.resolve(__dirname, "../../web/dist");
// its own data folder, named like the app id, so it can never share settings with another calculator app
app.setPath("userData", path.join(app.getPath("appData"), "io.github.userofit123.calculator"));
const USER = app.getPath("userData");
const STATE = path.join(USER, "window.json");
// the background and text colour of the last look, so the window (and its window buttons) open in its colours instead of
// white or the system's (written when the look changes)
const BOOT = path.join(USER, "boot.json");
// the only outside pages a link may open in the system browser
const LINKS = ["https://github.com/userofit123/calculator", "https://www.ecb.europa.eu/", "https://data.ecb.europa.eu/"];
const openLink = (url: string) => {
  try { const u = new URL(url); if (u.protocol === "https:" && LINKS.some((l) => { const a = new URL(l); return u.host === a.host && (a.pathname === "/" || u.pathname === a.pathname || u.pathname.startsWith(a.pathname + "/")); })) void shell.openExternal(u.href); } catch { /* not a link */ }
};
const DEFAULT_BG = "#17100d"; // the same first-open colour as index.html

// a standard, secure scheme: its own origin (localStorage keeps the look, history and rates), absolute paths like
// /assets/x.js resolve, and fetch/crypto behave as on https
protocol.registerSchemesAsPrivileged([{ scheme: SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, codeCache: true } }]);
// no spell-check dictionaries downloaded from Google, no background network services
app.commandLine.appendSwitch("disable-features", "SpellcheckService,MediaRouter,DialMediaRouteProvider,AutofillServerCommunication,OptimizationHints");

const readJson = <T>(f: string, d: T): T => { try { return JSON.parse(fs.readFileSync(f, "utf8")) as T; } catch { return d; } };
const writeJson = (f: string, v: unknown) => { try { fs.mkdirSync(USER, { recursive: true }); fs.writeFileSync(f + ".tmp", JSON.stringify(v)); fs.renameSync(f + ".tmp", f); } catch { /* next time it opens in the default size or colour */ } };
const isColour = (s: unknown): s is string => typeof s === "string" && /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(s);
interface Boot { bg?: string; fg?: string }
const bootSaved = (): Boot => readJson<Boot>(BOOT, {});
const saveBoot = (b: Boot) => { const o = bootSaved(); if (o.bg !== b.bg || o.fg !== b.fg) writeJson(BOOT, b); };

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml",
  ".png": "image/png", ".woff2": "font/woff2", ".json": "application/json", ".webmanifest": "application/manifest+json", ".txt": "text/plain; charset=utf-8",
};

// The page's rules: only its own files, plus the ECB rates. index.html's inline boot script (paints the saved look before
// anything loads) is allowed by its hash, worked out from the file itself so a change to it never needs a change here.
let csp = "";
function policy(html: string) {
  const hashes = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map((m) => `'sha256-${crypto.createHash("sha256").update(m[1]!).digest("base64")}'`);
  return [
    "default-src 'none'", `script-src 'self' ${hashes.join(" ")}`, "style-src 'self' 'unsafe-inline'", "img-src 'self' data: blob:", "font-src 'self' data:",
    `connect-src ${[ECB, ...BANKS].join(" ")}`, "manifest-src 'self'", "worker-src 'none'", "frame-src 'none'", "object-src 'none'", "base-uri 'none'", "form-action 'none'",
  ].join("; ");
}

async function serve(req: Request): Promise<Response> {
  const u = new URL(req.url);
  if (u.host !== HOST) return new Response(null, { status: 404 });
  let rel: string;
  try { rel = decodeURIComponent(u.pathname).replace(/^\/+/, ""); } catch { return new Response(null, { status: 404 }); }
  let file = path.join(WEB, path.normalize(rel));
  if (!file.startsWith(WEB + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    // a file that should be there but isn't (a missing chunk) is a 404; any other address is one of the app's pages
    if (path.extname(rel)) return new Response(null, { status: 404 });
    rel = "index.html"; file = path.join(WEB, rel);
  }
  const body = await fs.promises.readFile(file);
  const headers: Record<string, string> = { "content-type": MIME[path.extname(file)] ?? "application/octet-stream", "x-content-type-options": "nosniff" };
  if (file.endsWith(".html")) { if (!csp) csp = policy(body.toString("utf8")); headers["content-security-policy"] = csp; }
  return new Response(body, { headers });
}

let win: BrowserWindow | null = null;

// The first open is a phone-sized calculator, as GNOME Calculator 50 opens (360 wide, 616 tall with its header bar; here
// the title strip is part of the page, so a little taller). After that the window keeps the size and place it was left in.
// STATE_V: a size saved by a version before this default (C-53) is not reused, so everyone gets the new size once.
const DEF_W = 360, DEF_H = 640, MIN_W = 320, MIN_H = 480, STATE_V = 2;
interface WinState { v?: number; x?: number; y?: number; width: number; height: number; maximized?: boolean }
function savedState(): WinState {
  let s = readJson<WinState>(STATE, { width: DEF_W, height: DEF_H });
  if (s.v !== STATE_V) s = { width: DEF_W, height: DEF_H };
  const w = Math.max(MIN_W, Math.round(+s.width || DEF_W)), h = Math.max(MIN_H, Math.round(+s.height || DEF_H));
  // the saved place only if it is still on a screen (a monitor may have been unplugged since)
  if (typeof s.x === "number" && typeof s.y === "number") {
    const on = screen.getAllDisplays().some((d) => { const a = d.workArea; return s.x! + 80 > a.x && s.y! + 40 > a.y && s.x! < a.x + a.width - 80 && s.y! < a.y + a.height - 40; });
    if (on) return { x: s.x, y: s.y, width: w, height: h, maximized: !!s.maximized };
  }
  return { width: w, height: h, maximized: !!s.maximized };
}

// The window frame (Money Manager's, desktop/main.js): no system title bar. The page runs to the top of the window and
// leaves an empty strip TB px tall there (apps/web/src/styles/layout.css, html.dframe), which drags the window; the
// system's window buttons sit on it with no background of their own (the page shows through), in the look's text colour.
// The page sends its colours (frame:titlebar) whenever the look changes; the last ones are kept in boot.json, so the next
// open has the right buttons before the page loads. Windows and Linux (X11 and Wayland); macOS keeps its own title bar.
const TB = 38, OVERLAY_BG = "#00000000";
function frameOptions(boot: Boot): Electron.BrowserWindowConstructorOptions {
  if (process.platform === "darwin") return {};
  const fg = isColour(boot.fg) ? boot.fg : nativeTheme.shouldUseDarkColors || !isColour(boot.bg) ? "#e6e4ea" : "#1b1b22";
  return { titleBarStyle: "hidden", titleBarOverlay: { color: OVERLAY_BG, symbolColor: fg, height: TB } };
}

function createWindow() {
  const st = savedState();
  const boot = bootSaved();
  const w = new BrowserWindow({
    ...st, minWidth: MIN_W, minHeight: MIN_H, show: false, autoHideMenuBar: true, title: "Calculator",
    backgroundColor: isColour(boot.bg) ? boot.bg : DEFAULT_BG,
    ...frameOptions(boot),
    // the taskbar, alt-tab and window-list icon on Linux (Windows takes the program's own icon)
    icon: path.join(__dirname, "icon.png"),
    webPreferences: { preload: path.join(__dirname, "preload.cjs"), contextIsolation: true, sandbox: true, nodeIntegration: false, webviewTag: false, spellcheck: false, devTools: !app.isPackaged },
  });
  // maximize only when ready: on a hidden window it would show it early
  w.once("ready-to-show", () => { if (st.maximized) w.maximize(); w.show(); });

  // remember the size and place (not while maximized: then the size to come back to is kept)
  let t: NodeJS.Timeout | undefined;
  const save = () => { const max = w.isMaximized(); writeJson(STATE, { ...(max ? savedState() : w.getNormalBounds()), maximized: max, v: STATE_V }); };
  const remember = () => { clearTimeout(t); t = setTimeout(() => { if (!w.isDestroyed()) save(); }, 400); };
  w.on("resize", remember); w.on("move", remember); w.on("maximize", remember); w.on("unmaximize", remember);
  w.on("close", () => { clearTimeout(t); save(); });

  // links leave the app for the system browser (https only); the window itself never goes anywhere but the app
  w.webContents.setWindowOpenHandler(({ url }) => { openLink(url); return { action: "deny" }; });
  w.webContents.on("will-navigate", (e, url) => { if (!url.startsWith(ORIGIN + "/")) { e.preventDefault(); openLink(url); } });
  w.webContents.on("will-redirect", (e, url) => { if (!url.startsWith(ORIGIN + "/")) e.preventDefault(); });
  w.webContents.on("will-attach-webview", (e) => e.preventDefault());
  w.on("closed", () => { if (win === w) win = null; });
  void w.loadURL(ORIGIN + "/");
  return w;
}

// only the app's own page in its own window may change the window's colours
const fromWin = (e: Electron.IpcMainEvent) => !!win && !win.isDestroyed() && e.sender === win.webContents && !!e.senderFrame?.url.startsWith(ORIGIN + "/");
// the look's background, sent by the page whenever it changes (preload.ts, calcApp.setBars): the window's own colour
// follows it now (nothing white shows while resizing) and the next open starts in it
let lastBg = "";
ipcMain.on("look:bg", (e, bg: unknown) => {
  if (!fromWin(e) || !isColour(bg) || bg === lastBg) return;
  lastBg = bg;
  win!.setBackgroundColor(bg);
  saveBoot({ ...bootSaved(), bg });
});
// the look's background and text colour (core/theme.ts, desktopFrame.setTitleBar): the window buttons' symbols take the
// text colour (they have no background: the page shows through), and both are kept for the next open
let lastFrame = "";
ipcMain.on("frame:titlebar", (e, bg: unknown, fg: unknown) => {
  if (process.platform === "darwin" || !fromWin(e) || !isColour(bg) || !isColour(fg) || bg + fg === lastFrame) return;
  lastFrame = bg + fg;
  try { win!.setTitleBarOverlay({ color: OVERLAY_BG, symbolColor: fg, height: TB }); } catch { /* the buttons keep their colours */ }
  saveBoot({ bg, fg });
});

// ----- updates from GitHub Releases (task C-27, after Motus) -----
// The page asks (Settings → App & updates: automatic checks and downloads on by default, as in Motus; Check now); this process makes the requests, in
// sessions of their own that may reach GitHub and nothing else, so the page's own rules never include GitHub. The check is
// one GET of the public releases/latest API with no cookies and no identifiers. electron-updater (download only) would
// add an id of its own (a random UUID kept in userData/.updaterId, sent as x-user-staging-id): quietUpdater() stops it
// being made or kept, and githubOnly() strips the header anyway. Downloading is the person's tap or, with "Download
// updates automatically", the page's request after a check: electron-updater fetches latest.yml / latest-linux.yml and
// the installer from the release and checks its SHA-512 against latest.yml (its progress reaches the page as a share,
// validated, over update:progress). It installs on the person's "Restart to update" / "Install", or for the AppImage and
// the Windows installer also when the app is closed, only while automatic downloads are on (autoInstallOnAppQuit,
// update:onQuit). The .deb and .rpm are installed too (electron-updater's DebUpdater / RpmUpdater: dpkg or dnf / zypper
// through pkexec, which asks for the system password), so for them only the Install tap installs, never a quit.
const UPDATE_HOSTS = new Set(["api.github.com", "github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com"]);
const RELEASES_API = "https://api.github.com/repos/userofit123/calculator/releases/latest";
const STRIP_HEADERS = new Set(["cookie", "referer", "x-user-staging-id", "accept-language"]);
const MAX_RELEASE_JSON = 1024 * 1024;
/** electron-updater, set up to send nothing that tells one person from another. Its staged-rollout id
 *  (AppUpdater.getOrCreateStagingUserId: a random UUID written to userData/.updaterId and sent as x-user-staging-id on
 *  every request) becomes the same all-zero value for everyone and is never written; one left by an earlier version is
 *  deleted. Its other headers are accept, range, cache-control and User-Agent "electron-builder" (builder-util-runtime),
 *  none of them personal; no extra request headers are added. */
let quieted = false;
function quietUpdater() {
  if (quieted) return;
  quieted = true;
  (autoUpdater as unknown as { getOrCreateStagingUserId: () => Promise<string> }).getOrCreateStagingUserId = async () => "00000000-0000-0000-0000-000000000000";
  autoUpdater.requestHeaders = {};
  try { fs.rmSync(path.join(USER, ".updaterId"), { force: true }); } catch { /* not there */ }
  // RpmUpdater.doInstall first runs `which zypper`, and spawnSyncLog throws when a command ends with an error, as `which`
  // does when it finds nothing (Fedora has dnf, no zypper): every .rpm install would fail. A `which` that finds nothing
  // answers "" instead, so it goes on to `which dnf || which yum` as intended.
  // (marked, so it is never wrapped twice even if this runs again)
  type Spawn = ((cmd: string, args?: string[], env?: object) => string) & { calcQuiet?: true };
  const u = autoUpdater as unknown as { spawnSyncLog: Spawn };
  if (!u.spawnSyncLog.calcQuiet) {
    const run = u.spawnSyncLog.bind(u);
    const quiet: Spawn = (cmd, args = [], env = {}) => { try { return run(cmd, args, env); } catch (e) { if (/^which /.test(cmd)) return ""; throw e; } };
    quiet.calcQuiet = true;
    u.spawnSyncLog = quiet;
  }
  // an "error" event with no listener throws, which Electron shows as a main-process error dialog: an install on quit
  // that fails (an AppImage in a folder it can't write to) has nobody to tell, so it is let go quietly here (the
  // download and install handlers still catch their own errors)
  autoUpdater.on("error", () => { /* nothing to show: the next check or Install tries again */ });
}
/** Installs a ready download when the app is closed (AppImage, Windows; never a .deb / .rpm, whose install asks for the
 *  password). electron-updater adds its quit handler only when a download finishes while this is already on, and it is
 *  off during every download here, so it is added now. */
function installOnQuit(on: boolean) {
  autoUpdater.autoInstallOnAppQuit = on && !!downloaded && !PACKAGE;
  if (autoUpdater.autoInstallOnAppQuit) (autoUpdater as unknown as { addQuitHandler(): void }).addQuitHandler();
}
/** The response's text, refusing anything over `max` bytes (the API's answer is a few kB). */
async function smallText(r: Response, max: number): Promise<string> {
  if (Number(r.headers.get("content-length")) > max) throw new Error("too large");
  const reader = r.body?.getReader();
  if (!reader) return "";
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) { void reader.cancel(); throw new Error("too large"); }
    parts.push(value);
  }
  return Buffer.concat(parts).toString("utf8");
}
/** Only https to GitHub's hosts, and nothing in these sessions is kept on disk or sent back (no cookies, no cache). */
function githubOnly(s: Electron.Session) {
  s.webRequest.onBeforeRequest((d, cb) => { let ok = false; try { const u = new URL(d.url); ok = u.protocol === "https:" && UPDATE_HOSTS.has(u.hostname); } catch { /* no */ } cb({ cancel: !ok }); });
  // header names in any capitalisation: no cookies, no referrer, no electron-updater staging id, no language
  s.webRequest.onBeforeSendHeaders((d, cb) => {
    const h: Record<string, string> = {};
    for (const [k, v] of Object.entries(d.requestHeaders)) if (!STRIP_HEADERS.has(k.toLowerCase())) h[k] = v;
    cb({ requestHeaders: h });
  });
  s.setPermissionRequestHandler((_wc, _p, cb) => cb(false));
}
// A .deb / .rpm install: electron-builder (FpmTarget) writes resources/package-type ("deb" / "rpm") into those packages
// only, and electron-updater (main.js, doLoadAutoUpdater) picks DebUpdater / RpmUpdater from it, as read here
const PACKAGE = ((): "deb" | "rpm" | "" => {
  if (!app.isPackaged || process.platform !== "linux" || process.env.APPIMAGE) return "";
  try { const t = fs.readFileSync(path.join(process.resourcesPath, "package-type"), "utf8").trim(); return t === "deb" || t === "rpm" ? t : ""; } catch { return ""; }
})();
// "install": electron-updater can replace this copy (the AppImage, the Windows installer, the .deb / .rpm); "link":
// running from the source (or a macOS copy, which isn't signed), updated from the release page
const updateMode = (): "install" | "link" => (app.isPackaged && (process.platform === "win32" || (process.platform === "linux" && (!!process.env.APPIMAGE || !!PACKAGE))) ? "install" : "link");
// held here: a notification that is garbage-collected loses its click
let updateNotice: Notification | null = null;
const TEXT_KEYS = ["ready", "readyText", "failed", "failedText"] as const;
type DoneTexts = Record<(typeof TEXT_KEYS)[number], string>;
/** The page's words for the notification (in the language it shows), or null when they aren't four short strings. */
function doneTexts(x: unknown): DoneTexts | null {
  const o = x as Record<string, unknown> | null;
  return o && typeof o === "object" && TEXT_KEYS.every((k) => typeof o[k] === "string" && (o[k] as string).length <= 200 && !/[<>&\u0000-\u001f]/.test(o[k] as string)) ? (o as DoneTexts) : null;
}
/** When a download ends while the app is behind other windows (often an automatic one), a system notification, as Motus
 *  and Money Manager do; a click brings the window back on Settings → App & updates, where Install is. In front, the page says it. */
function updateDone(title: string, body: string) {
  if (!Notification.isSupported() || !win || win.isFocused()) return;
  updateNotice = new Notification({ title, body, icon: path.join(__dirname, "icon.png") });
  updateNotice.on("click", () => { if (!win) return; if (win.isMinimized()) win.restore(); win.show(); win.focus(); win.webContents.send("update:open"); });
  updateNotice.show();
}
let checkSession: Electron.Session | null = null;
let downloaded = "";
function fromApp(e: Electron.IpcMainInvokeEvent) { return !!win && e.sender === win.webContents && e.senderFrame?.url.startsWith(ORIGIN + "/"); }
function startUpdates() {
  // in memory only (no "persist:"): nothing of the check is written to disk
  checkSession = session.fromPartition("calc-update-check", { cache: false });
  githubOnly(checkSession);
  // electron-updater's own session (electronHttpExecutor: partition "electron-updater")
  githubOnly(session.fromPartition("electron-updater", { cache: false }));
  // an .updaterId an earlier version may have left goes now, without loading electron-updater before a download
  try { fs.rmSync(path.join(USER, ".updaterId"), { force: true }); } catch { /* not there */ }
  ipcMain.handle("update:version", (e) => (fromApp(e) ? app.getVersion() : ""));
  ipcMain.handle("update:mode", (e) => (fromApp(e) ? updateMode() : "link"));
  // what kind of copy this is, for Settings → App & updates
  ipcMain.handle("update:kind", (e) => (!fromApp(e) ? "" : !app.isPackaged ? "dev" : process.platform === "win32" ? "Windows" : process.platform === "darwin" ? "mac" : process.env.APPIMAGE ? "AppImage" : PACKAGE || "package"));
  // install a ready download when the app is closed: only while the person has "Download updates automatically" on
  // (C-52, as in Money Manager) and never a .deb / .rpm; otherwise only "Restart to update" / "Install" installs
  ipcMain.handle("update:onQuit", (e, on: unknown) => {
    if (!fromApp(e) || typeof on !== "boolean") throw new Error("Not allowed");
    installOnQuit(on);
  });
  // the release's tag, notes, page and draft flags, read and judged by the page (apps/web/src/core/releases.ts)
  ipcMain.handle("update:latest", async (e) => {
    if (!fromApp(e)) throw new Error("Not allowed");
    const r = await checkSession!.fetch(RELEASES_API, { headers: { accept: "application/vnd.github+json", "user-agent": "Calculator" }, credentials: "omit", cache: "no-store", signal: AbortSignal.timeout(20_000) })
      .catch(() => { throw new Error("Could not reach GitHub"); });
    if (r.status === 404) throw new Error("No release yet");
    if (r.status === 403 || r.status === 429) throw new Error("GitHub is busy, try again later");
    if (!r.ok) throw new Error("Could not reach GitHub");
    let j: Record<string, unknown>;
    try { j = JSON.parse(await smallText(r, MAX_RELEASE_JSON)) as Record<string, unknown>; } catch { throw new Error("GitHub's answer is unreadable"); }
    if (!j || typeof j !== "object") throw new Error("GitHub's answer is unreadable");
    const assets = Array.isArray(j.assets) ? (j.assets as Record<string, unknown>[]).map((a) => ({ name: a.name, browser_download_url: a.browser_download_url })) : [];
    return { tag_name: j.tag_name, body: j.body, html_url: j.html_url, draft: j.draft, prerelease: j.prerelease, assets };
  });
  ipcMain.handle("update:download", async (e, want: unknown, onQuit: unknown, words: unknown) => {
    if (!fromApp(e) || updateMode() !== "install" || typeof want !== "string" || (onQuit !== undefined && typeof onQuit !== "boolean")) throw new Error("Not allowed");
    const texts = doneTexts(words);
    quietUpdater();
    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = false;
    autoUpdater.allowDowngrade = false;
    autoUpdater.allowPrerelease = false;
    autoUpdater.logger = null;
    autoUpdater.removeAllListeners("download-progress");
    autoUpdater.on("download-progress", (p) => {
      // only a sensible share (0-1) reaches the taskbar and the page; anything else means "size unknown" (-1)
      const share = Number.isFinite(p?.total) && p.total > 0 && Number.isFinite(p.percent) ? Math.min(1, Math.max(0, p.percent / 100)) : -1;
      // 2: Electron's moving bar while the size is unknown, which only Windows draws; elsewhere no bar until there is a share
      win?.setProgressBar(share >= 0 ? share : process.platform === "win32" ? 2 : -1);
      win?.webContents.send("update:progress", share);
    });
    try {
      const r = await autoUpdater.checkForUpdates().catch(() => null);
      const v = r?.updateInfo?.version;
      // the version the page showed (and its notes) must be the one about to be downloaded
      if (!r || !v) throw new Error("Could not reach GitHub");
      if (v !== want) throw new Error("A different version was found: check again");
      // checks the file's SHA-512 against latest.yml; a damaged download fails here
      await autoUpdater.downloadUpdate();
      downloaded = v;
      // installs when the app is closed only when the person chose automatic downloads (never a .deb / .rpm)
      installOnQuit(onQuit === true);
      if (texts) updateDone(texts.ready, texts.readyText);
    } catch (err) {
      if (texts) updateDone(texts.failed, texts.failedText);
      throw new Error((err as Error)?.message?.startsWith("A different") ? (err as Error).message : "The download didn't finish or didn't match: try again");
    } finally { win?.setProgressBar(-1); }
  });
  ipcMain.handle("update:install", (e) => {
    if (!fromApp(e) || !downloaded) throw new Error("Nothing downloaded");
    // closes the app, installs (the Windows installer silently, the AppImage replaced in place, the .deb / .rpm through
    // pkexec, which asks for the password and waits for it) and starts it again. electron-updater reports a failed
    // install (the password prompt cancelled, dnf / dpkg failing) as an "error" event and keeps the app open and the
    // download ready, so the page says so and Install can be tapped again.
    let failed = false;
    const onError = () => { failed = true; };
    autoUpdater.on("error", onError);
    try { autoUpdater.quitAndInstall(true, true); } catch { failed = true; } finally { autoUpdater.removeListener("error", onError); }
    if (failed) throw new Error("The update wasn't installed: try again");
  });
}

app.setAppUserModelId("io.github.userofit123.calculator");
// one window: opening the app again brings the open one to the front
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("second-instance", () => { if (!app.isReady()) return; if (!win) { win = createWindow(); return; } if (win.isMinimized()) win.restore(); win.show(); win.focus(); });
  app.whenReady().then(() => {
    // no menu bar, like Motus; copy, paste and cut still work (Chromium handles them on Linux and Windows) and the
    // page handles every other key itself
    Menu.setApplicationMenu(null);
    const s = session.defaultSession;
    s.protocol.handle(SCHEME, serve);
    // nothing leaves the computer except the ECB rates the page asks for (defence behind the page's own rules)
    s.webRequest.onBeforeRequest((d, cb) => {
      const ok = d.url.startsWith(ORIGIN + "/") || d.url.startsWith(ECB + "/") || BANKS.some((b) => d.url.startsWith(b + "/")) || /^(data|blob|devtools|chrome-extension):/.test(d.url);
      cb({ cancel: !ok });
    });
    // no camera, microphone, location, notifications…; only writing to the clipboard (the Copy buttons)
    const allowed = new Set(["clipboard-sanitized-write"]);
    s.setPermissionRequestHandler((_wc, perm, cb) => cb(allowed.has(perm)));
    s.setPermissionCheckHandler((_wc, perm) => allowed.has(perm));
    startUpdates();
    win = createWindow();
  });
  app.on("window-all-closed", () => app.quit());
  // no other page, window or web view can be made by anything inside the app
  app.on("web-contents-created", (_e, wc) => { wc.setWindowOpenHandler(({ url }) => { openLink(url); return { action: "deny" }; }); });
}
