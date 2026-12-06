/**
 * Human-readable tracking log: one file per day in <data dir>/logs/tracking-YYYY-MM-DD.log.
 * Lines are written only when something changes, so a day stays a few hundred KB at most.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { toISODate } from "@tempo/shared";

const KEEP_DAYS = 14;

export function clockTime(ts: number): string {
  const d = new Date(ts);
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, "0")).join(":");
}

export function duration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

export class TrackLog {
  dir: string;
  private lastPrune = 0;

  constructor(dataDir: string) {
    this.dir = join(dataDir, "logs");
    mkdirSync(this.dir, { recursive: true });
    this.prune();
  }

  fileFor(date: string): string {
    return join(this.dir, `tracking-${date}.log`);
  }

  /** Appends one line. `tag` is a short fixed-width label such as APP, WEB, IDLE. */
  write(tag: string, message: string, ts = Date.now()) {
    try {
      appendFileSync(this.fileFor(toISODate(ts)), `${clockTime(ts)}  ${tag.padEnd(6)} ${message}\n`);
    } catch (e) {
      console.error("[log]", e);
    }
    if (ts - this.lastPrune > 6 * 3600_000) this.prune();
  }

  /** Dates (YYYY-MM-DD) that have a log, newest first. */
  dates(): string[] {
    return readdirSync(this.dir)
      .map((f) => /^tracking-(\d{4}-\d{2}-\d{2})\.log$/.exec(f)?.[1])
      .filter((d): d is string => !!d)
      .sort()
      .reverse();
  }

  read(date: string): string | null {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
    const f = this.fileFor(date);
    return existsSync(f) ? readFileSync(f, "utf8") : null;
  }

  private prune() {
    this.lastPrune = Date.now();
    const cutoff = toISODate(Date.now() - KEEP_DAYS * 86_400_000);
    for (const d of this.dates()) {
      if (d < cutoff) {
        try {
          unlinkSync(this.fileFor(d));
        } catch {
          /* in use or gone */
        }
      }
    }
  }
}
