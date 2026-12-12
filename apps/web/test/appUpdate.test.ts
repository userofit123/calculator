// The in-app update check's pure parts (apps/web/src/core/appUpdate.ts): when an automatic check is due, and which
// answers count as a made check rather than a failure
import { describe, it, expect, vi } from "vitest";
vi.hoisted(() => {
  const m = new Map<string, string>();
  (globalThis as { localStorage?: unknown }).localStorage = { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, String(v)), removeItem: (k: string) => void m.delete(k) };
});
import { checkNow, checkedThisRunNow, checkDue, autoDownloadDue, nothingNew, noticeShown, closeNotice, notice, upd, download, EVERY, GAP, EVERY_CHOICES, RETRY_GAP, ON_OPEN, NO_RELEASE, NO_ANDROID } from "../src/core/appUpdate";
import { readRelease, shareOf, pctOf, progressText } from "../src/core/releases";
import { tMsg, knownMsg } from "../src/core/msg";

describe("checkDue", () => {
  const now = 100 * EVERY;
  it("never when automatic checks are off", () => expect(checkDue({ auto: false, lastCheck: 0, lastFail: 0 }, now)).toBe(false));
  it("never checked: due", () => expect(checkDue({ auto: true, lastCheck: 0, lastFail: 0 }, now)).toBe(true));
  it("checked less than 6 hours ago: not due; 6 hours or more: due", () => {
    expect(checkDue({ auto: true, lastCheck: now - EVERY + 1, lastFail: 0 }, now)).toBe(false);
    expect(checkDue({ auto: true, lastCheck: now - EVERY, lastFail: 0 }, now)).toBe(true);
  });
  it("a failed check holds off the next automatic one for RETRY_GAP (repeated 'online' events don't re-check)", () => {
    expect(RETRY_GAP).toBeGreaterThanOrEqual(15 * 60_000);
    expect(checkDue({ auto: true, lastCheck: 0, lastFail: now - 1000 }, now)).toBe(false);
    expect(checkDue({ auto: true, lastCheck: 0, lastFail: now - RETRY_GAP + 1 }, now)).toBe(false);
    expect(checkDue({ auto: true, lastCheck: 0, lastFail: now - RETRY_GAP }, now)).toBe(true);
  });
  it("a recent made check still wins over an old failure", () => expect(checkDue({ auto: true, lastCheck: now - 60_000, lastFail: now - 2 * RETRY_GAP }, now)).toBe(false));
});

describe("checks when the app opens (C-77, Motus's rule)", () => {
  const now = 100 * EVERY;
  const base = { auto: true, lastFail: 0 };
  it("every 6 hours: opening the app looks again once the last check is an hour old, not sooner", () => {
    expect(checkDue({ ...base, every: "6h", lastCheck: now - ON_OPEN, opening: true }, now)).toBe(true);
    expect(checkDue({ ...base, every: "6h", lastCheck: now - ON_OPEN + 1, opening: true }, now)).toBe(false);
    // while the app stays open, only every 6 hours
    expect(checkDue({ ...base, every: "6h", lastCheck: now - ON_OPEN }, now)).toBe(false);
  });
  it("every time the app opens: coming back to the front after an hour counts as opening", () => {
    expect(checkDue({ ...base, every: "open", lastCheck: now - ON_OPEN, checkedThisRun: true, opening: true }, now)).toBe(true);
    expect(checkDue({ ...base, every: "open", lastCheck: now - 1000, checkedThisRun: true, opening: true }, now)).toBe(false);
  });
  it("once a day / once a week keep their gap, opening or not; off or just failed: never", () => {
    expect(checkDue({ ...base, every: "day", lastCheck: now - 2 * ON_OPEN, opening: true }, now)).toBe(false);
    expect(checkDue({ ...base, every: "week", lastCheck: now - GAP.day, opening: true }, now)).toBe(false);
    expect(checkDue({ ...base, auto: false, every: "6h", lastCheck: 0, opening: true }, now)).toBe(false);
    expect(checkDue({ ...base, every: "6h", lastCheck: 0, lastFail: now - 1000, opening: true }, now)).toBe(false);
  });
});

describe("nothingNew", () => {
  it("no release yet / no Android update are answers, not failures", () => {
    expect(nothingNew(NO_RELEASE)).toBe(true);
    expect(nothingNew(NO_ANDROID)).toBe(true);
  });
  it("a pre-release or draft as latest reads as no release yet", () => {
    expect(readRelease({ tag_name: "v9.0.0", prerelease: true })).toBe(NO_RELEASE);
    expect(readRelease({ tag_name: "v9.0.0", draft: true })).toBe(NO_RELEASE);
  });
  it("network and server problems are failures", () => {
    for (const m of ["Could not reach GitHub", "GitHub is busy, try again later", "GitHub's answer is unreadable", ""]) expect(nothingNew(m)).toBe(false);
  });
});

describe("How often (C-52)", () => {
  const now = 1000 * GAP.week;
  const base = { auto: true, lastFail: 0, checkedThisRun: false };
  it("offers Motus's 6 hours as the default and the other choices", () => {
    expect(EVERY).toBe(6 * 3600_000);
    expect(EVERY_CHOICES).toEqual(["open", "6h", "day", "week"]);
  });
  it("6 hours / a day / a week since the last check that got an answer", () => {
    for (const e of ["6h", "day", "week"] as const) {
      expect(checkDue({ ...base, every: e, lastCheck: now - GAP[e] + 1 }, now)).toBe(false);
      expect(checkDue({ ...base, every: e, lastCheck: now - GAP[e] }, now)).toBe(true);
    }
    expect(checkDue({ ...base, every: "week", lastCheck: now - GAP.day * 2 }, now)).toBe(false);
  });
  it("every time the app opens: once per run, however recent the last check", () => {
    expect(checkDue({ ...base, every: "open", lastCheck: now - 1000 }, now)).toBe(true);
    expect(checkDue({ ...base, every: "open", lastCheck: now - 1000, checkedThisRun: true }, now)).toBe(false);
  });
  it("off, or just after a failure: never", () => {
    for (const e of EVERY_CHOICES) {
      expect(checkDue({ ...base, auto: false, every: e, lastCheck: 0 }, now)).toBe(false);
      expect(checkDue({ ...base, every: e, lastCheck: 0, lastFail: now - 1 }, now)).toBe(false);
    }
  });
});

describe("autoDownloadDue (C-52)", () => {
  const now = 10 * RETRY_GAP;
  const s = { auto: true, autoDownload: true, latest: "1.2.0", mode: "install" as const, ready: false, downloading: false, wifiOnly: false, metered: null, lastFail: 0 };
  it("downloads what a check found when both switches are on", () => expect(autoDownloadDue(s, now)).toBe(true));
  it("not when either switch is off, nothing was found, or the copy updates from the release page", () => {
    expect(autoDownloadDue({ ...s, auto: false }, now)).toBe(false);
    expect(autoDownloadDue({ ...s, autoDownload: false }, now)).toBe(false);
    expect(autoDownloadDue({ ...s, latest: "" }, now)).toBe(false);
    expect(autoDownloadDue({ ...s, mode: "link" }, now)).toBe(false);
  });
  it("not twice: ready or running", () => {
    expect(autoDownloadDue({ ...s, ready: true }, now)).toBe(false);
    expect(autoDownloadDue({ ...s, downloading: true }, now)).toBe(false);
  });
  it("Only on Wi-Fi waits on mobile data; a device that can't tell doesn't wait", () => {
    expect(autoDownloadDue({ ...s, wifiOnly: true, metered: true }, now)).toBe(false);
    expect(autoDownloadDue({ ...s, wifiOnly: true, metered: false }, now)).toBe(true);
    expect(autoDownloadDue({ ...s, wifiOnly: true, metered: null }, now)).toBe(true);
    expect(autoDownloadDue({ ...s, wifiOnly: false, metered: true }, now)).toBe(true);
  });
  it("a failed download waits RETRY_GAP", () => {
    expect(autoDownloadDue({ ...s, lastFail: now - RETRY_GAP + 1 }, now)).toBe(false);
    expect(autoDownloadDue({ ...s, lastFail: now - RETRY_GAP }, now)).toBe(true);
  });
});

describe("download progress (C-52)", () => {
  it("shareOf: bytes over size, capped at 1; unknown or nonsense sizes are null", () => {
    expect(shareOf(50, 200)).toBe(0.25);
    expect(shareOf(300, 200)).toBe(1);
    for (const [a, b] of [[1, 0], [1, -5], [-1, 10], [Number.NaN, 10], [1, Infinity], ["1", 10], [1, undefined]]) expect(shareOf(a, b)).toBeNull();
  });
  it("pctOf: whole percent rounded down, 100 only when complete, clamped", () => {
    expect(pctOf(0)).toBe(0);
    expect(pctOf(0.426)).toBe(42);
    expect(pctOf(0.999)).toBe(99);
    expect(pctOf(1)).toBe(100);
    expect(pctOf(1.5)).toBe(100);
    expect(pctOf(-0.2)).toBe(0);
    expect(pctOf(Number.NaN)).toBe(0);
  });
  it("progressText: percent, else megabytes so far, else plain; all of them translatable", () => {
    expect(progressText(0.42)).toBe("Downloading 42%");
    expect(progressText(null, 3_140_000)).toBe("Downloading 3.1 MB");
    expect(progressText(null)).toBe("Downloading");
    expect(progressText(null, Number.NaN)).toBe("Downloading");
    for (const m of [progressText(0.42), progressText(null, 3_140_000), progressText(null)]) expect(knownMsg(m)).toBe(true);
    expect(tMsg("Downloading 3.1 MB")).toBe("Downloading 3.1 MB");
  });
});

describe("checkNow and \"every time the app opens\"", () => {
  const g = globalThis as { calcUpdate?: unknown };
  const bridge = (latest: () => Promise<unknown>) => ({ version: async () => "1.0.0", mode: async () => "link", kind: async () => "AppImage", latest });
  it("a failed check (offline) does not count as this run's check; a made one does", async () => {
    g.calcUpdate = bridge(async () => { throw new Error("Could not reach GitHub"); });
    await checkNow();
    expect(checkedThisRunNow()).toBe(false);
    g.calcUpdate = bridge(async () => ({ tag_name: "v1.0.0", html_url: "https://github.com/x/y/releases/tag/v1.0.0", body: "", draft: false, prerelease: false }));
    await checkNow();
    expect(checkedThisRunNow()).toBe(true);
    delete g.calcUpdate;
  });
});

describe("the update notice (C-77, as in Motus and Money Manager)", () => {
  it("shows when a newer version was found, not when up to date or offline (nothing found)", () => {
    expect(noticeShown({ latest: "0.3.6", closedFor: "", onSettings: false })).toBe(true);
    expect(noticeShown({ latest: "", closedFor: "", onSettings: false })).toBe(false);
  });
  it("keeps out of the way on Settings, where App & updates says it all", () => {
    expect(noticeShown({ latest: "0.3.6", closedFor: "", onSettings: true })).toBe(false);
  });
  it("closed for one version stays closed for it; a newer version shows again", () => {
    expect(noticeShown({ latest: "0.3.6", closedFor: "0.3.6", onSettings: false })).toBe(false);
    expect(noticeShown({ latest: "0.3.7", closedFor: "0.3.6", onSettings: false })).toBe(true);
  });
  it("closing hides it for this version until the app is opened again (Motus's rule): nothing is kept on the device", () => {
    upd.latest = "0.3.6";
    closeNotice();
    expect(notice.closedFor).toBe("0.3.6");
    expect(localStorage.getItem("calcUpdClosed")).toBeNull();
    notice.closedFor = ""; upd.latest = "";
  });
  const g = globalThis as { calcUpdate?: unknown };
  const rel = (v: string) => ({ tag_name: "v" + v, html_url: "https://github.com/userofit123/calculator/releases/tag/v" + v, body: "", draft: false, prerelease: false });
  it("offline: the check fails quietly (no throw), offers nothing and shows no notice", async () => {
    g.calcUpdate = { version: async () => "0.3.5", mode: async () => "link", kind: async () => "AppImage", latest: async () => { throw new Error("Could not reach GitHub"); } };
    await expect(checkNow()).resolves.toBeUndefined();
    expect(upd.error).toBe("Could not reach GitHub");
    expect(upd.latest).toBe("");
    expect(noticeShown({ latest: upd.latest, closedFor: "", onSettings: false })).toBe(false);
    delete g.calcUpdate;
  });
  it("a newer release is offered (version compared as numbers), and the desktop download gets the notification's words", async () => {
    const calls: unknown[][] = [];
    g.calcUpdate = { version: async () => "0.3.5", mode: async () => "install", kind: async () => "AppImage", latest: async () => rel("0.3.10"),
      onProgress: () => {}, download: async (...a: unknown[]) => { calls.push(a); } };
    upd.current = "0.3.5"; upd.mode = "install"; // the app's version is read once per run (an earlier test's bridge said 1.0.0)
    await checkNow();
    expect(upd.error).toBe("");
    expect(upd.latest).toBe("0.3.10");
    expect(noticeShown({ latest: upd.latest, closedFor: notice.closedFor, onSettings: false })).toBe(true);
    await download(true);
    expect(upd.ready).toBe(true);
    expect(calls[0]![0]).toBe("0.3.10");
    expect(calls[0]![2]).toMatchObject({ ready: "Version 0.3.10 is ready to install", failed: "Update failed" });
    delete g.calcUpdate;
  });
  it("the version found is kept on the device, so the next open shows the notice before any check; up to date forgets it", async () => {
    const kept = () => (JSON.parse(localStorage.getItem("calcUpdates")!) as { found?: { version: string; page: string } }).found;
    expect(kept()).toMatchObject({ version: "0.3.10", page: "https://github.com/userofit123/calculator/releases/tag/v0.3.10" });
    g.calcUpdate = { version: async () => "0.3.10", mode: async () => "install", kind: async () => "AppImage", latest: async () => rel("0.3.10") };
    upd.current = "0.3.10";
    await checkNow();
    expect(upd.latest).toBe("");
    expect(kept()).toBeUndefined();
    delete g.calcUpdate;
  });
});

describe("the app opening (C-77: the notice didn't show by itself on open)", () => {
  const g = globalThis as { calcUpdate?: unknown; requestAnimationFrame?: unknown; addEventListener?: unknown };
  const rel = (v: string) => ({ tag_name: "v" + v, html_url: "https://github.com/userofit123/calculator/releases/tag/v" + v, body: "", draft: false, prerelease: false });
  /** A fresh start of the app (a new module) with these saved update settings, on a desktop copy of 0.3.5. */
  async function open(saved: object) {
    localStorage.setItem("calcUpdates", JSON.stringify({ auto: true, every: "6h", autoDownload: false, wifiOnly: false, ...saved }));
    vi.resetModules();
    const latest = vi.fn(async () => rel("0.3.6"));
    g.calcUpdate = { version: async () => "0.3.5", mode: async () => "install", kind: async () => "AppImage", latest };
    g.requestAnimationFrame = (cb: () => void) => cb();
    g.addEventListener = () => {};
    vi.useFakeTimers();
    const m = await import("../src/core/appUpdate");
    m.startAppUpdates();
    await vi.advanceTimersByTimeAsync(50); // the first check runs just after the first paint, not seconds later
    vi.useRealTimers();
    delete g.calcUpdate; delete g.requestAnimationFrame; delete g.addEventListener;
    return { m, latest };
  }
  it("never checked: the first check runs at once and the notice shows", async () => {
    const { m, latest } = await open({ lastCheck: 0 });
    expect(latest).toHaveBeenCalledTimes(1);
    expect(m.upd.latest).toBe("0.3.6");
    expect(m.noticeShown({ latest: m.upd.latest, closedFor: m.notice.closedFor, onSettings: false })).toBe(true);
  });
  it("checked minutes ago and 0.3.6 found then: shown at once from the device, without asking GitHub again", async () => {
    const { m, latest } = await open({ lastCheck: Date.now() - 60_000, found: { version: "0.3.6", notes: "Notes", page: "https://github.com/userofit123/calculator/releases/tag/v0.3.6" } });
    expect(latest).not.toHaveBeenCalled();
    expect(m.upd.latest).toBe("0.3.6");
    expect(m.upd.notes).toBe("Notes");
  });
  it("checked over an hour ago: opening the app looks again (Motus's rule), though 6 hours haven't passed", async () => {
    const { m, latest } = await open({ lastCheck: Date.now() - 2 * 3600_000 });
    expect(latest).toHaveBeenCalledTimes(1);
    expect(m.upd.latest).toBe("0.3.6");
  });
  it("a kept version that is installed by now is forgotten, not offered", async () => {
    const { m } = await open({ lastCheck: Date.now() - 60_000, found: { version: "0.3.5", notes: "", page: "" } });
    expect(m.upd.latest).toBe("");
    expect((JSON.parse(localStorage.getItem("calcUpdates")!) as { found?: unknown }).found).toBeUndefined();
  });
});
