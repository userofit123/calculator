// In-app updates for the desktop and Android apps (task C-27, after Motus's updater; C-52 added Motus's App & updates
// settings: how often to check, automatic downloads, Only on Wi-Fi, the progress bar and the Android notification). The
// web app / PWA updates itself through its service worker (core/update.ts), which uses only How often (`upd.every`) and
// the last check from here.
// The check is one request to GitHub's public API (releases/latest; the Android app also reads the release's
// android-latest.json): no account, no identifiers, nothing about the person. It is made by the app itself (the desktop
// app's main process, the Android plugin), never by the page, so the page's own rules stay "the ECB only".
// Automatic checks (on by default, as in Motus): right after the app's first paint and then as often as Settings says
// (every time the app opens, every 6 hours (the default, Motus's), once a day or once a week), counted across restarts;
// with "every time" or "every 6 hours", opening the app or bringing it back to the front also looks again once the last
// check is an hour old (Motus's rule, so an update is noticed without waiting 6 hours). A newer version a check found is
// kept on the device, so the notice shows again at the next open without waiting for another check (C-77);
// after a failed check (offline, GitHub busy) another automatic try only after RETRY_GAP, however often the network
// comes back; "Check now" any time. "No release yet" and "this release has no Android update" are answers, not
// failures: they count as a check. "Download updates automatically" (on by default, as in Motus) then fetches what a
// check found in the background (with "Only on Wi-Fi", not on mobile data) and leaves it ready: installing is always the
// person's tap (Android's installer asks too, and so does the system's password prompt for the desktop .deb / .rpm; the
// AppImage and the Windows app also install when they are closed). Nothing here ever pops
// up or takes focus, so nobody is interrupted mid-typing (C-31).
import { reactive } from "vue";
import { readJson, writeJson } from "./prefs";
import { t } from "./i18n";
import { newer, readRelease, checkAndroidManifest, shareOf, progressText, RELEASES_API, type AndroidManifest } from "./releases";

/** What the desktop app's preload script exposes (apps/desktop/src/preload.ts). */
interface DesktopBridge {
  version(): Promise<string>;
  /** "install": AppImage, Windows installer, .deb or .rpm, electron-updater replaces the app; "link": a development
   *  copy (or macOS), the release page. */
  mode(): Promise<"install" | "link">;
  /** what kind of copy this is, for App & updates: "AppImage", "Windows", "mac", "deb", "rpm", "package" (another
   *  Linux copy) or "dev" */
  kind?(): Promise<string>;
  latest(): Promise<unknown>;
  /** the system notification's click: the page opens Settings → App & updates */
  onOpen?(cb: () => void): void;
  /** onQuit: install the download when the app is closed (only when the person chose automatic downloads); texts: the
   *  system notification's words when the download ends while the window is in the back */
  download(version: string, onQuit?: boolean, texts?: DoneTexts): Promise<void>;
  onProgress(cb: (share: number) => void): void;
  installOnQuit?(on: boolean): Promise<void>;
  install(): Promise<void>;
}
/** The desktop's system notification when a download ends behind other windows (as Motus and Money Manager do). */
interface DoneTexts { ready: string; readyText: string; failed: string; failedText: string }
type Plugin = { [m: string]: ((a?: unknown) => Promise<unknown>) | undefined } & { addListener?: (ev: string, cb: (e: never) => void) => Promise<{ remove(): void }> | { remove(): void } };
const g = globalThis as { calcUpdate?: DesktopBridge; Capacitor?: { getPlatform?: () => string; Plugins?: Record<string, Plugin> } };
const desktop = () => g.calcUpdate;
const android = () => (g.Capacitor?.getPlatform?.() === "android" ? g.Capacitor.Plugins?.CalcUpdater : undefined);
/** Whether this copy is an installed app that updates itself here (else the web app, which needs nothing). */
export const appUpdates = () => !!(desktop() || android());
export const onAndroid = () => !!android();

/** How often automatic checks look (Settings → App & updates → How often). */
export type Every = "open" | "6h" | "day" | "week";
export const EVERY_CHOICES: readonly Every[] = ["open", "6h", "day", "week"];
const HOUR = 3600_000;
/** The least time between two automatic checks; "open" looks once each time the app starts. */
export const GAP: Record<Every, number> = { open: 0, "6h": 6 * HOUR, day: 24 * HOUR, week: 7 * 24 * HOUR };
/** The default, Motus's: every 6 hours */
export const EVERY = GAP["6h"];

/** A newer version a check found, kept so the next open offers it at once (Android: with its checked manifest). */
interface Found { version: string; notes: string; page: string; manifest?: unknown }
interface Prefs { auto: boolean; every: Every; autoDownload: boolean; wifiOnly: boolean; lastCheck: number; found?: Found }
const KEY = "calcUpdates";
const saved = readJson<Partial<Prefs>>(KEY, {});

export const upd = reactive({
  /** Check for updates automatically */
  auto: saved.auto !== false,
  every: (EVERY_CHOICES.includes(saved.every as Every) ? saved.every : "6h") as Every,
  /** Download updates automatically (Motus's default: on) */
  autoDownload: saved.autoDownload !== false,
  /** Only on Wi-Fi: an automatic download waits while the connection is metered (Android) */
  wifiOnly: saved.wifiOnly === true,
  lastCheck: typeof saved.lastCheck === "number" ? saved.lastCheck : 0,
  current: "",
  /** where `error` came from: "check" (a later check failed; the notice keeps saying a version waits), "download", "install" */
  errorFrom: "" as "" | "check" | "download" | "install",
  /** what kind of copy: "android", "AppImage", "Windows", "mac", "deb", "rpm", "package", "dev" ("" until known) */
  kind: "",
  /** Android's version code, shown as the build */
  build: "",
  /** the newer version found, "" when up to date or not checked */
  latest: "",
  notes: "",
  page: "",
  mode: "install" as "install" | "link",
  checking: false,
  downloading: false,
  /** 0-1 while a download runs, null when unknown */
  progress: null as number | null,
  /** the newer version is downloaded and checked, ready to install */
  ready: false,
  /** Install was tapped and hasn't answered yet (a .deb / .rpm waits for the system's password prompt) */
  installing: false,
  /** Android: whether it can tell a metered connection (then Only on Wi-Fi shows) */
  canTellMetered: false,
  /** Android: may the app show the download's notification ("granted", "denied", "prompt"; "" elsewhere) */
  notify: "" as "" | "granted" | "denied" | "prompt",
  status: "",
  error: "",
});
/** The message to show: the desktop app's IPC wraps errors as "Error invoking remote method 'x': Error: ...". */
const said = (e: unknown, fallback: string) => String((e as Error)?.message || "").replace(/^Error invoking remote method '[^']*':\s*(?:Error:\s*)?/, "") || fallback;
let found: Found | undefined = saved.found && typeof saved.found === "object" ? saved.found : undefined;
const save = () => writeJson(KEY, { auto: upd.auto, every: upd.every, autoDownload: upd.autoDownload, wifiOnly: upd.wifiOnly, lastCheck: upd.lastCheck, found } satisfies Prefs);
/** A check that got an answer, also the web app's service-worker check (core/update.ts): for "Checked ..." and How often. */
export function noteCheck() { upd.lastCheck = Date.now(); save(); }
let manifest: AndroidManifest | null = null;

/** The update notice (shell/UpdateNotice.vue, as in Motus): closed by the person for one version until the app is
 *  opened again (Motus's rule, so a waiting update isn't forgotten); a newer version shows it again at once. */
export const notice = reactive({ closedFor: "" });
export function closeNotice() { notice.closedFor = upd.latest; }
/** Whether the notice shows: a newer version was found and the notice wasn't closed for it, and Settings isn't open
 *  (App & updates says all of it there). */
export const noticeShown = (s: { latest: string; closedFor: string; onSettings: boolean }) => !!s.latest && s.closedFor !== s.latest && !s.onSettings;

/** Answers that mean "nothing to update to" rather than "the check failed": the check counts as made. */
export const NO_RELEASE = "No release yet";
export const NO_ANDROID = "The release has no Android update";
export const nothingNew = (msg: string) => msg === NO_RELEASE || msg === NO_ANDROID;
/** After a failed check or download, no automatic try before this much time has passed (GitHub's rate limits). */
export const RETRY_GAP = 15 * 60_000;
/** Opening the app or bringing it back to the front looks again when the last check is this old (Motus's ON_OPEN_EVERY),
 *  with "every time the app opens" and "every 6 hours". */
export const ON_OPEN = HOUR;
/** Whether an automatic check is due: automatic checks on, not within RETRY_GAP of a failed one, and then "open": not
 *  yet in this run of the app; otherwise the chosen gap since the last check that got an answer. `opening`: the app has
 *  just opened or come back to the front, which with "open" and "6h" also looks once the last check is ON_OPEN old. */
export function checkDue(s: { auto: boolean; every?: Every; lastCheck: number; lastFail: number; checkedThisRun?: boolean; opening?: boolean }, now: number): boolean {
  if (!s.auto || now - s.lastFail < RETRY_GAP) return false;
  const every = s.every ?? "6h";
  if (s.opening && (every === "open" || every === "6h") && now - s.lastCheck >= ON_OPEN) return true;
  if (every === "open") return !s.checkedThisRun;
  return now - s.lastCheck >= GAP[every];
}
/** Whether to download what a check found without a tap: automatic checks and downloads on, a newer version found that
 *  this copy can install itself, nothing ready or running, not on a metered connection with Only on Wi-Fi, and not
 *  within RETRY_GAP of a failed download. `metered` null: the device can't tell, so it doesn't wait. */
export function autoDownloadDue(s: { auto: boolean; autoDownload: boolean; latest: string; mode: "install" | "link"; ready: boolean; downloading: boolean; wifiOnly: boolean; metered: boolean | null; lastFail: number }, now: number): boolean {
  return s.auto && s.autoDownload && !!s.latest && s.mode === "install" && !s.ready && !s.downloading
    && !(s.wifiOnly && s.metered === true) && now - s.lastFail >= RETRY_GAP;
}
/** When the last check failed, and the last automatic download (this run only; a restart may try again at once). */
let lastFail = 0, lastDlFail = 0, checkedThisRun = false;
/** Whether a check has got an answer in this run of the app (for tests). */
export const checkedThisRunNow = () => checkedThisRun;

async function androidGet(url: string): Promise<unknown> {
  const r = (await android()!.get!({ url })) as { status?: number; body?: string };
  if (r?.status === 404) throw new Error(NO_RELEASE);
  if (r?.status === 403 || r?.status === 429) throw new Error("GitHub is busy, try again later");
  if (!r || r.status !== 200 || typeof r.body !== "string") throw new Error("Could not reach GitHub");
  try { return JSON.parse(r.body); } catch { throw new Error("GitHub's answer is unreadable"); }
}
const isNotify = (s: unknown): s is "granted" | "denied" | "prompt" => s === "granted" || s === "denied" || s === "prompt";

let started: Promise<void> | null = null;
function start() {
  return (started ??= (async () => {
    try {
      const d = desktop(), a = android();
      if (d) { upd.current = await d.version(); upd.mode = await d.mode(); upd.kind = String((await d.kind?.().catch(() => "")) ?? ""); }
      else if (a) {
        const v = (await a.version!()) as { version?: string; install?: boolean; build?: number } | null;
        upd.current = String(v?.version ?? "");
        upd.kind = "android";
        upd.build = typeof v?.build === "number" && Number.isInteger(v.build) && v.build > 0 ? String(v.build) : "";
        // Android 5.1-6 can't install from the app (CalcUpdaterPlugin): the release page instead
        upd.mode = v?.install === false ? "link" : "install";
        upd.canTellMetered = true;
        await refreshNotify();
        // a download that finished before the app was closed is still ready (the plugin checked it again)
        const s = (await a.staged!().catch(() => null)) as { version?: string; downloading?: string } | null;
        if (s?.version && newer(s.version, upd.current)) { upd.latest = s.version; upd.ready = true; upd.status = `Version ${s.version} is ready to install`; }
        // a download started before the app was swiped away still runs (CalcUpdaterPlugin's foreground service): follow it
        else if (s?.downloading && newer(s.downloading, upd.current)) { upd.latest = s.downloading; void follow(a); }
      }
      restoreFound();
    } catch { /* the version stays unknown: no update is offered */ }
  })());
}

/** Offers the newer version an earlier check found (kept on the device), unless it is installed by now or was refused:
 *  the notice and App & updates show it at once, before the next check. */
function restoreFound() {
  const f = found;
  if (!f || typeof f.version !== "string" || !newer(f.version, upd.current)) { if (f) { found = undefined; save(); } return; }
  if (upd.latest && upd.latest !== f.version) return; // Android: a staged or running download of another version wins
  if (android() && upd.mode === "install") {
    const m = checkAndroidManifest(f.manifest, f.version);
    if (typeof m === "string") return;
    manifest = m;
  }
  upd.latest = f.version; upd.notes = typeof f.notes === "string" ? f.notes : ""; upd.page = typeof f.page === "string" ? f.page : "";
  if (!upd.ready) upd.status = !desktop() && upd.mode === "link" ? `Version ${f.version} is available: install the update from the release page` : `Version ${f.version} is available`;
}

/** Android: whether the download's notification may show (asked of the phone again at every look: it can change in
 *  the phone's settings). */
export async function refreshNotify(): Promise<void> {
  const a = android();
  if (!a?.notifyState) return;
  const r = (await a.notifyState().catch(() => null)) as { state?: unknown } | null;
  if (isNotify(r?.state)) upd.notify = r.state;
}
/** Android 13+: asks to show notifications (the download's progress and "Update ready - tap to install"). Only ever
 *  from the person's tap (Allow, turning on automatic downloads, Download), never by itself. */
export async function askNotify(): Promise<void> {
  const a = android();
  if (!a?.askNotify || upd.notify === "granted") return;
  const r = (await a.askNotify().catch(() => null)) as { state?: unknown } | null;
  if (isNotify(r?.state)) upd.notify = r.state;
}

/** Asks GitHub for the latest release. Never throws: problems end up in `upd.error`. */
export async function checkNow(): Promise<void> {
  if (!appUpdates() || upd.checking || upd.downloading) return;
  upd.checking = true; upd.error = ""; upd.errorFrom = "";
  try {
    await start();
    const d = desktop();
    const raw = d ? await d.latest() : await androidGet(RELEASES_API);
    const rel = readRelease(raw);
    if (typeof rel === "string") throw new Error(rel);
    upd.lastCheck = Date.now(); save();
    checkedThisRun = true; // only a check that got an answer counts for "every time the app opens"
    if (!newer(rel.version, upd.current)) {
      found = undefined; save();
      upd.latest = ""; upd.ready = false; upd.status = upd.current ? `Version ${upd.current} is the latest` : ""; return;
    }
    if (!d && upd.mode === "install") {
      if (!rel.manifestUrl) throw new Error(NO_ANDROID);
      const m = checkAndroidManifest(await androidGet(rel.manifestUrl), rel.version);
      if (typeof m === "string") throw new Error(m);
      manifest = m;
    }
    // a ready download of an older version gives way to the newer one (the next download replaces its file)
    if (upd.latest !== rel.version) upd.ready = false;
    upd.latest = rel.version; upd.notes = rel.notes; upd.page = rel.page;
    found = { version: rel.version, notes: rel.notes, page: rel.page, manifest: manifest && manifest.version === rel.version ? manifest : undefined }; save();
    upd.status = upd.ready ? `Version ${rel.version} is ready to install`
      : !d && upd.mode === "link" ? `Version ${rel.version} is available: install the update from the release page` : `Version ${rel.version} is available`;
    lastFail = 0;
  } catch (e) {
    const msg = said(e, "Could not reach GitHub");
    if (nothingNew(msg)) {
      // GitHub answered: nothing (usable) to update to, so this is a made check, not one to retry soon
      found = undefined; upd.lastCheck = Date.now(); save(); lastFail = 0; checkedThisRun = true;
      upd.latest = ""; upd.ready = false; upd.status = msg;
    } else { upd.error = msg; upd.errorFrom = "check"; lastFail = Date.now(); }
  } finally { upd.checking = false; }
}

/** The Android notification's words, in the language shown (the plugin falls back to English). */
const noticeTexts = (v: string) => ({
  channel: t("upd.nChannel"),
  downloading: t("upd.nDownloading", { v }),
  ready: t("upd.nReady"),
  readyText: t("upd.nReadyText", { v }),
  failed: t("upd.nFailed"),
  failedText: t("upd.nFailedText"),
});

/** Downloads the newer version and checks it (desktop: electron-updater's SHA-512 from latest.yml; Android: size,
 *  SHA-256 from android-latest.json and the same signing certificate as the installed app). `byHand`: the person
 *  tapped Download, so Android may ask once to show the download's notification. */
export async function download(byHand = false): Promise<void> {
  if (!upd.latest || upd.downloading || upd.ready) return;
  if (byHand && upd.notify === "prompt") await askNotify();
  await track(async (at) => {
    const d = desktop(), a = android();
    if (d) {
      const v = upd.latest;
      d.onProgress((p) => at(p));
      await d.download(v, upd.autoDownload, { ...noticeTexts(v), ready: t("upd.ready", { v }) });
    }
    else if (a) {
      const m = manifest;
      if (!m || m.version !== upd.latest) throw new Error("Check for updates again first");
      await androidProgress(a, at, () => a.download!({ ...m, texts: noticeTexts(m.version) }));
    }
  });
}

/** Android: follows a download that started before the page was opened again (it carries on when the app is swiped
 *  away), with its progress, to "ready" or its error like download(). */
async function follow(a: Plugin): Promise<void> {
  if (upd.downloading) return;
  await track(async (at) => {
    const r = (await androidProgress(a, at, () => a.attach!())) as { idle?: boolean } | null;
    // it ended just before: the checked file is there, or it failed
    if (r?.idle && !((await a.staged!()) as { version?: string } | null)?.version) throw new Error("The download didn't finish: try again");
  });
}

/** Runs a download with the progress bar, then "ready" or the error. `at(share)`: share < 0 when the size is unknown
 *  (the bar then moves without a number). */
async function track(go: (at: (share: number, bytes?: number) => void) => Promise<void>): Promise<void> {
  upd.downloading = true; upd.progress = null; upd.error = ""; upd.errorFrom = ""; upd.status = progressText(null);
  const at = (share: number, bytes?: number) => {
    upd.progress = typeof share === "number" && Number.isFinite(share) && share >= 0 ? Math.min(1, share) : null;
    upd.status = progressText(upd.progress, bytes);
  };
  try {
    await go(at);
    upd.ready = true; upd.status = `Version ${upd.latest} is ready to install`; lastDlFail = 0;
  } catch (e) {
    upd.error = said(e, "The download didn't finish"); upd.errorFrom = "download"; upd.status = ""; lastDlFail = Date.now();
  } finally { upd.downloading = false; upd.progress = null; }
}

/** The plugin's "progress" events to `at` while `run` lasts. */
async function androidProgress(a: Plugin, at: (share: number, bytes?: number) => void, run: () => Promise<unknown>): Promise<unknown> {
  const h = (await a.addListener?.("progress", (({ loaded, total }: { loaded: number; total: number }) => at(shareOf(loaded, total) ?? -1, loaded)) as (e: never) => void)) ?? null;
  try { return await run(); } finally { h?.remove(); }
}

/** Desktop: closes the app, installs and starts the new version (a .deb / .rpm after the system's password prompt; when
 *  that fails the download stays ready and Install can be tapped again). Android: opens Android's installer, which
 *  asks first. */
export async function install(): Promise<void> {
  if (!upd.ready || upd.installing) return;
  upd.error = ""; upd.errorFrom = ""; upd.installing = true;
  try { const d = desktop(); if (d) await d.install(); else await android()?.install!(); }
  catch (e) { upd.error = said(e, "Could not start the installer"); upd.errorFrom = "install"; }
  finally { upd.installing = false; }
}

export function setAuto(on: boolean) { upd.auto = on; save(); if (on) void tick(); }
export function setEvery(v: Every) { if (!EVERY_CHOICES.includes(v)) return; upd.every = v; save(); void tick(); }
/** Turning automatic downloads on is a tap: on Android 13+ it may ask once to show the download's notification. */
export async function setAutoDownload(on: boolean) {
  upd.autoDownload = on; save();
  // the desktop app installs a ready download on quit only while automatic downloads are chosen
  void desktop()?.installOnQuit?.(on).catch(() => {});
  if (on) { await askNotify(); void tick(); }
}
export function setWifiOnly(on: boolean) { upd.wifiOnly = on; save(); if (!on) void tick(); }

async function metered(): Promise<boolean | null> {
  const a = android();
  if (!a?.metered) return null;
  const r = (await a.metered().catch(() => null)) as { metered?: unknown } | null;
  return typeof r?.metered === "boolean" ? r.metered : null;
}

let busy = false;
/** `opening`: the app has just opened or come back to the front (see checkDue) */
const tick = async (opening = false) => {
  if (busy) return;
  busy = true;
  try {
    await start();
    if (checkDue({ auto: upd.auto, every: upd.every, lastCheck: upd.lastCheck, lastFail, checkedThisRun, opening }, Date.now())) await checkNow();
    const s = { auto: upd.auto, autoDownload: upd.autoDownload, latest: upd.latest, mode: upd.mode, ready: upd.ready, downloading: upd.downloading, wifiOnly: upd.wifiOnly, lastFail: lastDlFail };
    if (!autoDownloadDue({ ...s, metered: null }, Date.now())) return;
    // asked only when it matters (a download is due), and only on Android
    if (autoDownloadDue({ ...s, metered: upd.wifiOnly ? await metered() : null }, Date.now())) await download();
  } finally { busy = false; }
};
let running = false;
/** Called by UpdateButton.vue when it mounts (later calls do nothing): in the apps, the automatic checks and
 *  downloads; elsewhere nothing. The first check runs just after the first paint (as in Motus, at once on open; the
 *  request is made by the app, not the page, so typing is never slowed). */
export function startAppUpdates() {
  if (running || !appUpdates()) return;
  running = true;
  void start();
  requestAnimationFrame(() => setTimeout(() => void tick(true), 0));
  // every 15 minutes: whether a check is due, or a waiting download can start (a phone back on Wi-Fi)
  setInterval(() => void tick(), 15 * 60_000);
  addEventListener("online", () => void tick());
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") { void refreshNotify(); void tick(true); } });
}

/** a .deb / .rpm: Install asks for the system password, and nothing installs when the app is closed */
export const isPackage = () => upd.kind === "deb" || upd.kind === "rpm";
