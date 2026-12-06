/** Local SQLite storage (Node's built-in node:sqlite — no native build). */
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { DEFAULT_SETTINGS, isBrowserKey } from "@tempo/shared";
import type { ChartColor, Item, ItemKind, Settings, Span } from "@tempo/shared";

interface ItemRow {
  id: string;
  kind: string;
  key: string;
  name: string;
  category: string;
  color: string;
  excluded: number;
  daily_limit: number | null;
  first_seen: number;
}

function toItem(r: ItemRow): Item {
  return {
    id: r.id,
    kind: r.kind as ItemKind,
    key: r.key,
    name: r.name,
    category: r.category,
    color: r.color as ChartColor,
    excluded: !!r.excluded,
    dailyLimitMinutes: r.daily_limit,
    firstSeen: r.first_seen,
  };
}

export class Store {
  db: DatabaseSync;
  path: string;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true });
    this.path = join(dataDir, "tempo.sqlite");
    this.db = new DatabaseSync(this.path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL; -- every save is forced to disk, so a power cut can't undo it
      CREATE TABLE IF NOT EXISTS items (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        key TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        category TEXT NOT NULL,
        color TEXT NOT NULL,
        excluded INTEGER NOT NULL DEFAULT 0,
        daily_limit INTEGER,
        first_seen INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS spans (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        item_id TEXT NOT NULL,
        start INTEGER NOT NULL,
        end INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS spans_start ON spans(start);
      CREATE INDEX IF NOT EXISTS spans_item_end ON spans(item_id, end);
      CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
    if (!this.getKV("schema")) this.setKV("schema", "1");
    this.migrate();
  }

  /** Schema 2: spans.via = the browser a website visit happened in. Older visits get a best guess. */
  private migrate() {
    const cols = (this.db.prepare("PRAGMA table_info(spans)").all() as unknown as Array<{ name: string }>).map((c) => c.name);
    if (!cols.includes("via")) this.db.exec("ALTER TABLE spans ADD COLUMN via TEXT");
    if (Number(this.getKV("schema")) < 2) {
      const n = this.backfillVia();
      this.setKV("schema", "2");
      if (n) console.log(`[db] matched ${n} earlier website visits to a browser`);
    }
  }

  /**
   * For website visits recorded before Tempo stored the browser: use the browser that was in front
   * closest in time (within 15 minutes), otherwise the browser used most overall.
   */
  backfillVia(): number {
    const items = this.items();
    const browsers = new Set(items.filter((i) => i.kind === "app" && isBrowserKey(i.key)).map((i) => i.id));
    const webs = new Set(items.filter((i) => i.kind === "web").map((i) => i.id));
    if (!browsers.size || !webs.size) return 0;
    const rows = this.db.prepare("SELECT id, item_id, start, end FROM spans WHERE via IS NULL ORDER BY start").all() as unknown as Array<{
      id: number; item_id: string; start: number; end: number;
    }>;
    const bSpans = (this.db.prepare("SELECT item_id, start, end FROM spans ORDER BY start").all() as unknown as Array<{ item_id: string; start: number; end: number }>)
      .filter((s) => browsers.has(s.item_id));
    const totals = new Map<string, number>();
    for (const s of bSpans) totals.set(s.item_id, (totals.get(s.item_id) ?? 0) + s.end - s.start);
    const fallback = [...totals.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? [...browsers][0];
    const NEAR = 15 * 60_000;
    const update = this.db.prepare("UPDATE spans SET via = ? WHERE id = ?");
    let n = 0;
    this.transaction(() => {
      for (const s of rows) {
        if (!webs.has(s.item_id)) continue;
        // binary search for the first browser span starting after this visit
        let lo = 0, hi = bSpans.length;
        while (lo < hi) {
          const mid = (lo + hi) >> 1;
          if (bSpans[mid].start < s.start) lo = mid + 1;
          else hi = mid;
        }
        let best: string | null = null;
        let bestGap = Infinity;
        for (let i = Math.max(0, lo - 3); i < Math.min(bSpans.length, lo + 3); i++) {
          const b = bSpans[i];
          const gap = s.start > b.end ? s.start - b.end : b.start > s.end ? b.start - s.end : 0;
          if (gap < bestGap) { bestGap = gap; best = b.item_id; }
        }
        update.run(bestGap <= NEAR && best ? best : fallback, s.id);
        n++;
      }
    });
    return n;
  }

  // ---------- key/value ----------
  getKV(key: string): string | null {
    const r = this.db.prepare("SELECT value FROM kv WHERE key = ?").get(key) as { value: string } | undefined;
    return r?.value ?? null;
  }
  setKV(key: string, value: string) {
    this.db.prepare("INSERT INTO kv(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  // ---------- settings ----------
  getSettings(): Settings {
    const raw = this.getKV("settings");
    return raw ? { ...DEFAULT_SETTINGS, ...JSON.parse(raw) } : { ...DEFAULT_SETTINGS };
  }
  saveSettings(s: Settings) {
    this.setKV("settings", JSON.stringify(s));
  }

  /** Secret the Chrome extension must send; created on first run. */
  pairingToken(reset = false): string {
    let t = this.getKV("pairing");
    if (!t || reset) {
      t = randomBytes(4).toString("hex").toUpperCase(); // short enough to type, e.g. "9F3A1C2B"
      this.setKV("pairing", t);
    }
    return t;
  }

  // ---------- items ----------
  items(): Item[] {
    return (this.db.prepare("SELECT * FROM items").all() as unknown as ItemRow[]).map(toItem);
  }
  itemByKey(key: string): Item | null {
    const r = this.db.prepare("SELECT * FROM items WHERE key = ?").get(key) as ItemRow | undefined;
    return r ? toItem(r) : null;
  }
  itemById(id: string): Item | null {
    const r = this.db.prepare("SELECT * FROM items WHERE id = ?").get(id) as ItemRow | undefined;
    return r ? toItem(r) : null;
  }
  insertItem(i: Item) {
    this.db
      .prepare("INSERT OR IGNORE INTO items(id, kind, key, name, category, color, excluded, daily_limit, first_seen) VALUES(?,?,?,?,?,?,?,?,?)")
      .run(i.id, i.kind, i.key, i.name, i.category, i.color, i.excluded ? 1 : 0, i.dailyLimitMinutes, i.firstSeen);
  }
  updateItem(id: string, patch: Partial<Pick<Item, "name" | "category" | "excluded" | "dailyLimitMinutes">>) {
    if (patch.name !== undefined) this.db.prepare("UPDATE items SET name = ? WHERE id = ?").run(patch.name, id);
    if (patch.category !== undefined) this.db.prepare("UPDATE items SET category = ? WHERE id = ?").run(patch.category, id);
    if (patch.excluded !== undefined) this.db.prepare("UPDATE items SET excluded = ? WHERE id = ?").run(patch.excluded ? 1 : 0, id);
    if (patch.dailyLimitMinutes !== undefined) this.db.prepare("UPDATE items SET daily_limit = ? WHERE id = ?").run(patch.dailyLimitMinutes, id);
  }

  // ---------- spans ----------
  insertSpan(itemId: string, start: number, end: number, via: string | null = null): number {
    const r = this.db.prepare("INSERT INTO spans(item_id, start, end, via) VALUES(?,?,?,?)").run(itemId, start, end, via);
    return Number(r.lastInsertRowid);
  }
  setSpanEnd(id: number, end: number) {
    this.db.prepare("UPDATE spans SET end = ? WHERE id = ?").run(end, id);
  }
  deleteSpan(id: number) {
    this.db.prepare("DELETE FROM spans WHERE id = ?").run(id);
  }
  /** Spans overlapping [from, to). */
  spansBetween(from: number, to: number): Span[] {
    return (this.db.prepare("SELECT item_id, start, end, via FROM spans WHERE end > ? AND start < ? ORDER BY start").all(from, to) as unknown as Array<{ item_id: string; start: number; end: number; via: string | null }>).map(
      (r) => ({ itemId: r.item_id, start: r.start, end: r.end, via: r.via }),
    );
  }
  latestSpan(itemId: string): Span | null {
    const r = this.db.prepare("SELECT start, end FROM spans WHERE item_id = ? ORDER BY end DESC LIMIT 1").get(itemId) as { start: number; end: number } | undefined;
    return r ? { itemId, start: r.start, end: r.end } : null;
  }
  allSpans(): Span[] {
    return this.spansBetween(0, Number.MAX_SAFE_INTEGER);
  }
  hasSpan(itemId: string, start: number): boolean {
    return !!this.db.prepare("SELECT 1 FROM spans WHERE item_id = ? AND start = ?").get(itemId, start);
  }
  deleteBefore(ts: number): number {
    return Number(this.db.prepare("DELETE FROM spans WHERE end < ?").run(ts).changes);
  }
  deleteEverything() {
    this.db.exec("DELETE FROM spans; DELETE FROM items; DELETE FROM kv WHERE key LIKE 'notified:%' OR key LIKE 'weekly:%';");
  }
  checkpoint() {
    try {
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } catch (e) {
      console.error("[db] checkpoint failed", e);
    }
  }
  transaction(fn: () => void) {
    this.db.exec("BEGIN");
    try {
      fn();
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
}
