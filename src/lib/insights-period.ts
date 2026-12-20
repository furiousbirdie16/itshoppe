/**
 * The Business Insights date period, picked the way Shopee's Shop Performance
 * does: Real-Time (today so far), Yesterday, Past 7 / 30 Days (ending
 * yesterday, so a whole day is never half counted), one day, one week
 * (Monday to Sunday), one month, or all time.
 */
import {
  addDays, differenceInCalendarDays, endOfDay, endOfMonth, endOfWeek, format, isSameYear,
  startOfDay, startOfMonth, startOfWeek, subDays, subMonths,
} from "date-fns";

export type PeriodKind = "realtime" | "yesterday" | "7d" | "30d" | "day" | "week" | "month" | "all";
export type Period = { kind: PeriodKind; /** The day, week or month picked, for those kinds. */ date?: Date };

export const PERIOD_OPTIONS: { kind: PeriodKind; label: string }[] = [
  { kind: "realtime", label: "Real-Time" },
  { kind: "yesterday", label: "Yesterday" },
  { kind: "7d", label: "Past 7 Days" },
  { kind: "30d", label: "Past 30 Days" },
  { kind: "day", label: "By Day" },
  { kind: "week", label: "By Week" },
  { kind: "month", label: "By Month" },
  { kind: "all", label: "All Time" },
];

/** Shopee's weeks run Monday to Sunday. */
export const WEEK = { weekStartsOn: 1 } as const;

/** Far enough back to take in every sale. */
const ALL_TIME_START = new Date(2000, 0, 1);

export function periodRange(p: Period, now = new Date()): { from: Date; to: Date } {
  const yesterday = subDays(now, 1);
  const d = p.date ?? now;
  switch (p.kind) {
    case "realtime": return { from: startOfDay(now), to: endOfDay(now) };
    case "yesterday": return { from: startOfDay(yesterday), to: endOfDay(yesterday) };
    case "7d": return { from: startOfDay(subDays(now, 7)), to: endOfDay(yesterday) };
    case "30d": return { from: startOfDay(subDays(now, 30)), to: endOfDay(yesterday) };
    case "day": return { from: startOfDay(d), to: endOfDay(d) };
    case "week": return { from: startOfWeek(d, WEEK), to: endOfDay(endOfWeek(d, WEEK)) };
    case "month": return { from: startOfMonth(d), to: endOfDay(endOfMonth(d)) };
    case "all": return { from: ALL_TIME_START, to: endOfDay(now) };
  }
}

/**
 * The period the changes are measured against: the one just before, and as
 * long. A month compares with the month before, up to the same day of it when
 * this month is still running. All time has nothing before it.
 */
export function previousRange(p: Period, now = new Date()): { from: Date; to: Date; days: number } | null {
  if (p.kind === "all") return null;
  const { from, to } = periodRange(p, now);
  const end = to > now ? endOfDay(now) : to;
  if (p.kind === "month") {
    const prevFrom = startOfMonth(subMonths(from, 1));
    const lastDay = Math.min(differenceInCalendarDays(end, from), differenceInCalendarDays(endOfMonth(prevFrom), prevFrom));
    const prevTo = endOfDay(addDays(prevFrom, lastDay));
    return { from: prevFrom, to: prevTo, days: lastDay + 1 };
  }
  const days = Math.max(1, differenceInCalendarDays(end, from) + 1);
  return { from: startOfDay(subDays(from, days)), to: endOfDay(subDays(from, 1)), days };
}

/** "13 Dec - 19 Dec", "Dec 2026", "Today until 15:42", for the Date Period line. */
export function periodText(p: Period, now = new Date()): string {
  const { from, to } = periodRange(p, now);
  if (p.kind === "realtime") return `Today until ${format(now, "HH:mm")}`;
  if (p.kind === "all") return "All time";
  if (p.kind === "month") return format(from, "MMM yyyy");
  const day = (x: Date) => format(x, isSameYear(x, now) ? "d MMM" : "d MMM yyyy");
  if (differenceInCalendarDays(to, from) === 0) return day(from);
  return `${day(from)} - ${day(to)}`;
}
