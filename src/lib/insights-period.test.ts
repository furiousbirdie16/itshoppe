import { describe, expect, it } from "vitest";
import { format } from "date-fns";
import { periodRange, periodText, previousRange, type Period } from "./insights-period";

// Sunday 20 Dec 2026, mid-afternoon.
const NOW = new Date(2026, 11, 20, 15, 42);
const d = (x: Date) => format(x, "yyyy-MM-dd");
const range = (p: Period) => { const r = periodRange(p, NOW); return [d(r.from), d(r.to)]; };

describe("periodRange", () => {
  it("covers today for Real-Time and only yesterday for Yesterday", () => {
    expect(range({ kind: "realtime" })).toEqual(["2026-12-20", "2026-12-20"]);
    expect(range({ kind: "yesterday" })).toEqual(["2026-12-19", "2026-12-19"]);
  });

  it("ends the past 7 and 30 days yesterday, like Shopee", () => {
    expect(range({ kind: "7d" })).toEqual(["2026-12-13", "2026-12-19"]);
    expect(range({ kind: "30d" })).toEqual(["2026-11-20", "2026-12-19"]);
  });

  it("takes a whole Monday-to-Sunday week and a whole month", () => {
    expect(range({ kind: "day", date: new Date(2026, 11, 15) })).toEqual(["2026-12-15", "2026-12-15"]);
    expect(range({ kind: "week", date: new Date(2026, 11, 16) })).toEqual(["2026-12-14", "2026-12-20"]);
    expect(range({ kind: "week", date: new Date(2026, 11, 20) })).toEqual(["2026-12-14", "2026-12-20"]);
    expect(range({ kind: "month", date: new Date(2026, 1, 9) })).toEqual(["2026-02-01", "2026-02-28"]);
  });
});

describe("previousRange", () => {
  const prev = (p: Period) => { const r = previousRange(p, NOW)!; return [d(r.from), d(r.to), r.days]; };

  it("is the same number of days just before", () => {
    expect(prev({ kind: "7d" })).toEqual(["2026-12-06", "2026-12-12", 7]);
    expect(prev({ kind: "yesterday" })).toEqual(["2026-12-18", "2026-12-18", 1]);
    expect(prev({ kind: "week", date: new Date(2026, 11, 9) })).toEqual(["2026-11-30", "2026-12-06", 7]);
  });

  it("compares a month with the month before, to the same day while it is running", () => {
    expect(prev({ kind: "month", date: new Date(2026, 10, 5) })).toEqual(["2026-10-01", "2026-10-30", 30]);
    expect(prev({ kind: "month", date: new Date(2026, 2, 1) })).toEqual(["2026-02-01", "2026-02-28", 28]);
    expect(prev({ kind: "month", date: NOW })).toEqual(["2026-11-01", "2026-11-20", 20]);
  });

  it("has nothing before all time", () => {
    expect(previousRange({ kind: "all" }, NOW)).toBeNull();
  });
});

describe("periodText", () => {
  it("reads like Shopee's Date Period", () => {
    expect(periodText({ kind: "7d" }, NOW)).toBe("13 Dec - 19 Dec");
    expect(periodText({ kind: "realtime" }, NOW)).toBe("Today until 15:42");
    expect(periodText({ kind: "day", date: new Date(2025, 5, 3) }, NOW)).toBe("3 Jun 2025");
    expect(periodText({ kind: "month", date: NOW }, NOW)).toBe("Dec 2026");
  });
});
