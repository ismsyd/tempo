/**
 * The tracking loop: once per second, decide what (if anything) is being used
 * and extend or start a span. See plan §5 for the rules implemented here.
 */
import { basename } from "node:path";
import { categorize, colorFor, slug } from "@tempo/shared";
import type { Item } from "@tempo/shared";
import type { Store } from "./db.ts";
import { getForeground, getIdleSeconds } from "./win32.ts";
import { fallbackName, fileDescription } from "./names.ts";
import { BROWSER_NAMES, EXT_FRESH_MS, browserItemKey, browserOf, pickReport } from "./browsers.ts";
import type { ExtensionState } from "./browsers.ts";
import { clockTime, duration } from "./tracklog.ts";
import type { TrackLog } from "./tracklog.ts";

const ALIVE_MS = 10 * 60_000; // a "still running" line in the log this often
const clip = (s: string, n = 70) => (s.length > n ? `${s.slice(0, n - 1)}...` : s);

const TICK_MS = 1000;
const FLUSH_MS = 10_000; // crash safety: open span written at least this often
const CONTINUE_GAP_MS = 3_000; // same item within this gap extends the span
const SLEEP_GAP_MS = 15_000; // a longer gap between ticks means the PC slept
const MIN_SPAN_MS = 1_000;

const IGNORED = new Set(["lockapp.exe", "searchhost.exe", "shellexperiencehost.exe", "startmenuexperiencehost.exe", "screenclippinghost.exe"]);

interface OpenSpan {
  id: number;
  itemId: string;
  via: string | null;
  start: number;
  end: number;
  flushedAt: number;
}

export class Tracker {
  store: Store;
  /** Latest report from the extension, per browser id ("chrome", "brave", "edge", ...) */
  ext = new Map<string, ExtensionState>();
  current: { itemId: string; name: string } | null = null;
  private open: OpenSpan | null = null;
  private lastTick = 0;
  private timer: NodeJS.Timeout | null = null;
  private naming = new Set<string>();
  log: TrackLog | null;
  private lastState = "";
  private lastAlive = 0;

  constructor(store: Store, log: TrackLog | null = null) {
    this.store = store;
    this.log = log;
  }

  start() {
    this.timer = setInterval(() => {
      try {
        this.tick(Date.now());
      } catch (e) {
        console.error("[tracker]", e);
      }
    }, TICK_MS);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.close(this.open?.end ?? Date.now());
  }

  /** Writes the open span's latest end so API reads include the current second. */
  flush() {
    if (this.open) {
      this.store.setSpanEnd(this.open.id, this.open.end);
      this.open.flushedAt = Date.now();
    }
  }

  /** Browsers whose extension reported recently. */
  connectedBrowsers(now = Date.now()): string[] {
    return [...this.ext.entries()].filter(([, s]) => now - s.at < EXT_FRESH_MS).map(([b]) => b);
  }
  extensionConnected(now = Date.now()): boolean {
    return this.connectedBrowsers(now).length > 0;
  }

  /** Writes a log line only when the tracking state actually changes. */
  private note(key: string, tag: string, message: string, ts: number) {
    if (key === this.lastState) return;
    this.lastState = key;
    this.log?.write(tag, message, ts);
  }

  /** Why a browser window got no website: used in the log. */
  private missingWebsiteReason(browser: string, now: number): string {
    const own = this.ext.get(browser);
    const name = BROWSER_NAMES[browser] ?? browser;
    if (!own && this.ext.size === 0) return "no extension has reported yet (not installed, not paired, or Tempo just started)";
    if (!own) return `the extension isn't reporting from ${name} (not installed or not paired there)`;
    return `${name}'s extension last reported ${duration(now - own.at)} ago - too old to trust (limit ${EXT_FRESH_MS / 1000}s)`;
  }

  tick(now: number) {
    // Sleep / hibernate: close at the last tick we saw
    if (this.lastTick && now - this.lastTick > SLEEP_GAP_MS) {
      this.log?.write("SLEEP", `no checks for ${duration(now - this.lastTick)} (PC asleep/hibernated, or Tempo was paused) -> session closed at ${clockTime(this.lastTick)}`, now);
      this.close(this.lastTick);
      this.lastState = "";
    }
    this.lastTick = now;

    const s = this.store.getSettings();
    const fg = getForeground();
    const exe = fg?.exePath ? basename(fg.exePath).toLowerCase() : null;
    const browser = browserOf(fg?.exePath ?? null);
    const ext = browser ? pickReport(browser, this.ext, now) : null;
    const extFresh = !!ext;
    const isBrowser = !!browser;
    const mediaPlaying = isBrowser && extFresh && !!ext?.audible;

    const idle = getIdleSeconds();
    if (now - this.lastAlive >= ALIVE_MS) this.alive(now, idle);

    if (idle >= s.idleTimeoutMinutes * 60 && !mediaPlaying) {
      const from = now - idle * 1000;
      this.note("idle", "IDLE", `no keyboard/mouse input for ${duration(idle * 1000)} (idle timeout ${s.idleTimeoutMinutes}m) -> stopped counting from ${clockTime(from)}`, now);
      return this.close(Math.max(this.open?.start ?? 0, from));
    }
    if (!fg) {
      this.note("none", "NONE", "no window in front -> not counted", now);
      return this.close(now);
    }
    if (exe && IGNORED.has(exe)) {
      if (exe === "lockapp.exe") this.note("lock", "LOCK", "lock screen -> not counted", now);
      else this.note(`skip:${exe}`, "SKIP", `Windows shell (${exe}: Start menu, search...) -> not counted`, now);
      return this.close(now);
    }

    let item: Item | null = null;
    let via: string | null = null;
    let why = "";
    let whyKey = "";
    const bname = browser ? (BROWSER_NAMES[browser] ?? browser) : "";
    if (isBrowser && s.trackWebsites && extFresh) {
      if (ext!.incognito && s.ignorePrivateWindows) {
        this.note("private", "PRIV", `private/incognito window in ${bname} -> not counted`, now);
        return this.close(now);
      }
      const extDesc = `extension report ${duration(now - ext!.at)} old${ext!.focused ? "" : ", says window not focused"}`;
      if (ext!.domain) {
        via = this.ensureApp(fg.exePath, fg.title, now).id; // the browser this visit happens in
        item = this.ensureWeb(ext!.domain, now);
        why = `in ${bname} [${exe}] | ${extDesc}`;
        whyKey = "web";
      } else if (s.trackApps) {
        item = this.ensureApp(fg.exePath, fg.title, now);
        why = `[${exe}] no website: the tab isn't a web page (new tab, browser settings, PDF, extension page...) | ${extDesc}`;
        whyKey = "browser-page";
      }
    } else if (s.trackApps) {
      item = this.ensureApp(fg.exePath, fg.title, now);
      if (isBrowser) {
        why = `[${exe}] no website: ${s.trackWebsites ? this.missingWebsiteReason(browser!, now) : "website tracking is switched off"}`;
        whyKey = "browser-no-ext";
      } else {
        why = `[${exe ?? "unknown program"}]`;
      }
    }
    if (!item) {
      this.note(`paused:${exe}`, "PAUSE", `${fg.title ? `"${clip(fg.title)}" ` : ""}[${exe}] -> not counted (app tracking is switched off)`, now);
      return this.close(now);
    }
    if (item.excluded) {
      this.note(`excluded:${item.id}`, "EXCL", `${item.name} is on the excluded list -> not counted`, now);
      return this.close(now);
    }
    const media = idle >= s.idleTimeoutMinutes * 60 ? " | idle, but the tab is playing audio -> still counting" : "";
    const title = item.kind === "app" && fg.title ? `  "${clip(fg.title)}"` : "";
    this.note(`item:${item.id}:${whyKey}:${media ? "m" : ""}`, item.kind === "web" ? "WEB" : "APP", `${item.name}  ${why}${media}${title}`, now);

    this.current = { itemId: item.id, name: item.name };
    const o = this.open;
    if (o && o.itemId === item.id && o.via === via && now - o.end <= CONTINUE_GAP_MS) {
      o.end = now;
      if (now - o.flushedAt >= FLUSH_MS) this.flush();
      return;
    }
    this.close(o?.end ?? now);
    const start = now - TICK_MS;
    this.open = { id: this.store.insertSpan(item.id, start, now, via), itemId: item.id, via, start, end: now, flushedAt: now };
  }

  private close(end: number) {
    const o = this.open;
    this.current = null;
    if (!o) return;
    this.open = null;
    const e = Math.max(o.start, Math.min(end, o.end + TICK_MS));
    if (e - o.start < MIN_SPAN_MS) this.store.deleteSpan(o.id);
    else {
      this.store.setSpanEnd(o.id, e);
      const name = this.store.itemById(o.itemId)?.name ?? o.itemId;
      this.log?.write("SAVED", `${name}  ${clockTime(o.start)}-${clockTime(e)}  (${duration(e - o.start)})`);
    }
  }

  /** Periodic heartbeat line, so gaps in the log show when Tempo itself wasn't running. */
  private alive(now: number, idle: number) {
    this.lastAlive = now;
    const exts = [...this.ext.entries()].map(([b, st]) => `${BROWSER_NAMES[b] ?? b} ${duration(now - st.at)} ago`).join(", ") || "none";
    this.log?.write("ALIVE", `tracking: ${this.current?.name ?? "nothing"} | idle ${duration(idle * 1000)} | extension reports: ${exts}`, now);
  }

  private ensureWeb(domain: string, now: number): Item {
    const key = domain;
    const found = this.store.itemByKey(key);
    if (found) return found;
    const id = `w-${slug(domain)}`;
    const item: Item = {
      id, kind: "web", key, name: domain, category: categorize("web", domain), color: colorFor(id),
      excluded: false, dailyLimitMinutes: null, firstSeen: now,
    };
    this.store.insertItem(item);
    return this.store.itemByKey(key)!;
  }

  private ensureApp(exePath: string | null, title: string, now: number): Item {
    let key: string;
    let name: string;
    if (!exePath) {
      key = "unknown";
      name = "Unknown app (admin)";
    } else if (basename(exePath).toLowerCase() === "applicationframehost.exe") {
      // Microsoft Store apps (Settings, Calculator...) all live inside this host; use the window title
      const t = title.split(" - ").pop()!.trim() || "Windows app";
      key = `uwp:${t.toLowerCase()}`;
      name = t;
    } else {
      const b = browserOf(exePath);
      const special = b ? browserItemKey(b) : null; // Opera GX / Chromium share an exe name with another browser
      key = special ?? basename(exePath).toLowerCase();
      name = special ? BROWSER_NAMES[b!] : fallbackName(exePath);
    }
    const found = this.store.itemByKey(key);
    if (found) return found;
    const id = `a-${slug(key.replace(/\.exe$/, "").replace(/^uwp:/, ""))}`;
    const item: Item = {
      id, kind: "app", key, name, category: categorize("app", key), color: colorFor(id),
      excluded: false, dailyLimitMinutes: null, firstSeen: now,
    };
    this.store.insertItem(item);
    // Look up the nicer name in the background
    if (exePath && !key.startsWith("uwp:") && key === basename(exePath).toLowerCase() && !this.naming.has(key)) {
      this.naming.add(key);
      fileDescription(exePath).then((n) => n && n !== name && this.store.updateItem(id, { name: n }));
    }
    return this.store.itemByKey(key)!;
  }
}
