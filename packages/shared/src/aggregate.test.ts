import { describe, expect, it } from "vitest";
import { aggregateItem, aggregateWeek, mergeSessions } from "./aggregate.ts";
import { HOUR, MINUTE, addDays, splitByHour, startOfWeek } from "./time.ts";
import { generateDemoData } from "./demo.ts";
import type { Item } from "./types.ts";

const monday = new Date(2026, 10, 16).getTime(); // Mon Nov 16 2026
const item = (id: string, kind: "app" | "web" = "app"): Item => ({
  id, kind, key: id, name: id, category: "Dev", color: "sage", excluded: false, dailyLimitMinutes: null, firstSeen: 0,
});

describe("time helpers", () => {
  it("splits spans on hour boundaries", () => {
    const s = monday + 9 * HOUR + 50 * MINUTE;
    const parts = splitByHour(s, s + 20 * MINUTE);
    expect(parts).toHaveLength(2);
    expect((parts[0].end - parts[0].start) / MINUTE).toBe(10);
  });
  it("finds the week start for Monday and Sunday weeks", () => {
    const wed = monday + 2 * 24 * HOUR + 5 * HOUR;
    expect(startOfWeek(wed, 1)).toBe(monday);
    expect(startOfWeek(wed, 0)).toBe(addDays(monday, -1));
  });
});

describe("sessions", () => {
  it("merges spans with gaps under 2 minutes", () => {
    const a = { itemId: "x", start: 0, end: 10 * MINUTE };
    const b = { itemId: "x", start: 11 * MINUTE, end: 20 * MINUTE };
    const c = { itemId: "x", start: 30 * MINUTE, end: 35 * MINUTE };
    const out = mergeSessions([c, a, b]);
    expect(out).toHaveLength(2);
    expect(out[0].minutes).toBe(19);
  });
});

describe("aggregateWeek", () => {
  it("splits a span crossing midnight into two days", () => {
    const start = monday + 23 * HOUR + 30 * MINUTE;
    const res = aggregateWeek([item("a")], [{ itemId: "a", start, end: start + HOUR }], monday, addDays(monday, 8));
    expect(res.perDay[0]).toBeCloseTo(30);
    expect(res.perDay[1]).toBeCloseTo(30);
    expect(res.totalMinutes).toBeCloseTo(60);
    expect(res.daysElapsed).toBe(7);
  });
  it("uses elapsed days for the average in the current week", () => {
    const now = monday + 2 * 24 * HOUR + 12 * HOUR; // Wed noon
    const res = aggregateWeek([item("a")], [{ itemId: "a", start: monday + 10 * HOUR, end: monday + 13 * HOUR }], monday, now);
    expect(res.daysElapsed).toBe(3);
    expect(res.dailyAverageMinutes).toBeCloseTo(60);
    expect(res.isCurrentWeek).toBe(true);
  });
  it("ignores excluded items and data after now", () => {
    const ex = { ...item("b"), excluded: true };
    const now = monday + 12 * HOUR;
    const res = aggregateWeek(
      [item("a"), ex],
      [
        { itemId: "a", start: monday + 11 * HOUR, end: monday + 14 * HOUR },
        { itemId: "b", start: monday + 9 * HOUR, end: monday + 10 * HOUR },
      ],
      monday,
      now,
    );
    expect(res.totalMinutes).toBeCloseTo(60);
    expect(res.items.map((r) => r.id)).toEqual(["a"]);
  });
  it("filters and counts apps vs websites", () => {
    const res = aggregateWeek(
      [item("a"), item("w", "web")],
      [
        { itemId: "a", start: monday + HOUR, end: monday + 2 * HOUR },
        { itemId: "w", start: monday + 3 * HOUR, end: monday + 4 * HOUR },
      ],
      monday,
      addDays(monday, 7),
      { filter: "web" },
    );
    expect(res.counts).toEqual({ all: 2, apps: 1, web: 1 });
    expect(res.items.map((r) => r.id)).toEqual(["w"]);
  });
});

describe("websites grouped under their browser", () => {
  const brave = { ...item("a-brave"), key: "brave.exe", name: "Brave" };
  const wa = { ...item("w-wa", "web"), name: "web.whatsapp.com" };
  const yt = { ...item("w-yt", "web"), name: "youtube.com" };
  const code = { ...item("a-code"), name: "VS Code" };
  const spans = [
    { itemId: "a-brave", start: monday + HOUR, end: monday + HOUR + 10 * MINUTE },
    { itemId: "w-wa", start: monday + 2 * HOUR, end: monday + 2 * HOUR + 30 * MINUTE, via: "a-brave" },
    { itemId: "w-yt", start: monday + 3 * HOUR, end: monday + 3 * HOUR + 60 * MINUTE, via: "a-brave" },
    { itemId: "w-yt", start: monday + 4 * HOUR, end: monday + 4 * HOUR + 5 * MINUTE }, // browser unknown
    { itemId: "a-code", start: monday + 5 * HOUR, end: monday + 5 * HOUR + 20 * MINUTE },
  ];
  const all = [brave, wa, yt, code];
  const week = (filter?: "all" | "apps" | "web", query?: string) => aggregateWeek(all, spans, monday, addDays(monday, 7), { filter, query });

  it("shows a browser's total including its websites, with the sites inside", () => {
    const b = week().items.find((r) => r.id === "a-brave")!;
    expect(b.minutes).toBeCloseTo(100);
    expect(b.ownMinutes).toBeCloseTo(10);
    expect(b.children!.map((c) => [c.id, Math.round(c.minutes)])).toEqual([["w-yt", 60], ["w-wa", 30]]);
  });
  it("keeps visits with an unknown browser as their own row", () => {
    const top = week().items.map((r) => r.id);
    expect(top).toEqual(["a-brave", "a-code", "w-yt"]);
    expect(week().items.find((r) => r.id === "w-yt")!.minutes).toBeCloseTo(5);
  });
  it("keeps the Websites tab and searches flat", () => {
    expect(week("web").items.map((r) => [r.id, Math.round(r.minutes)])).toEqual([["w-yt", 65], ["w-wa", 30]]);
    expect(week(undefined, "whatsapp").items.map((r) => r.id)).toEqual(["w-wa"]);
  });
  it("never counts time twice", () => {
    const w = week();
    const shown = w.items.reduce((t, r) => t + r.minutes, 0);
    expect(shown).toBeCloseTo(w.totalMinutes);
  });
  it("gives the browser's detail page its websites", () => {
    const d = aggregateItem(all, spans, "a-brave", monday, addDays(monday, 7))!;
    expect(d.totalMinutes).toBeCloseTo(100);
    expect(d.ownMinutes).toBeCloseTo(10);
    expect(d.websites.map((s) => s.id)).toEqual(["w-yt", "w-wa"]);
  });
});

describe("aggregateItem", () => {
  it("builds heatmap and time-of-day buckets", () => {
    const res = aggregateItem([item("a")], [{ itemId: "a", start: monday + 10 * HOUR, end: monday + 11 * HOUR + 30 * MINUTE }], "a", monday, addDays(monday, 7))!;
    expect(res.heatmap[0][10]).toBeCloseTo(60);
    expect(res.heatmap[0][11]).toBeCloseTo(30);
    expect(res.timeOfDay.morning).toBeCloseTo(90);
    expect(res.sessionCount).toBe(1);
    expect(res.averageSessionSeconds).toBeCloseTo(90 * 60);
  });
});

describe("demo data", () => {
  it("is deterministic and non-empty", () => {
    const now = monday + 2 * 24 * HOUR + 16 * HOUR;
    const a = generateDemoData(now);
    const b = generateDemoData(now);
    expect(a.spans.length).toBe(b.spans.length);
    expect(a.items).toHaveLength(42);
    const week = aggregateWeek(a.items, a.spans, addDays(monday, -7), now);
    expect(week.totalMinutes).toBeGreaterThan(1500);
    expect(week.items[0].name).toBe("Figma");
  });
});
