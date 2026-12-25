/**
 * The date period for Business Insights and Invoices, laid out like Shopee's Shop
 * Performance: the period in words on top, then a row of choices that
 * scrolls sideways on a phone. By Day, By Week and By Month open a calendar
 * to pick which one.
 */
import { useState } from "react";
import { format, getMonth, getYear, isAfter, isSameMonth, startOfMonth } from "date-fns";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { Calendar } from "@/components/ui/calendar";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import { PERIOD_OPTIONS, WEEK, periodRange, periodText, type Period, type PeriodKind } from "@/lib/insights-period";

const chipClass = (active: boolean) => cn(
  "shrink-0 whitespace-nowrap rounded-md border px-3 py-1.5 text-sm transition-colors",
  active ? "border-primary text-primary" : "border-transparent bg-muted/70 text-foreground hover:bg-muted",
);

export function InsightsPeriodPicker({ value, onChange }: { value: Period; onChange: (p: Period) => void }) {
  const [open, setOpen] = useState<PeriodKind | null>(null);
  const pick = (p: Period) => { onChange(p); setOpen(null); };
  const today = new Date();

  return (
    <div className="rounded-lg border bg-card p-3">
      <div className="flex items-baseline gap-2 text-sm">
        <span className="font-medium">Date Period</span>
        <span className="text-muted-foreground" data-testid="period-text">{periodText(value)}</span>
      </div>
      <div
        role="radiogroup" aria-label="Date period"
        className="-mx-3 mt-2.5 flex gap-2 overflow-x-auto px-3 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {PERIOD_OPTIONS.map(({ kind, label }) => {
          const active = value.kind === kind;
          if (kind !== "day" && kind !== "week" && kind !== "month") {
            return (
              <button key={kind} type="button" role="radio" aria-checked={active} className={chipClass(active)} onClick={() => pick({ kind })}>
                {label}
              </button>
            );
          }
          const picked = active ? value.date : undefined;
          return (
            <Popover key={kind} open={open === kind} onOpenChange={(o) => setOpen(o ? kind : null)}>
              <PopoverTrigger asChild>
                <button type="button" role="radio" aria-checked={active} className={chipClass(active)}>{label}</button>
              </PopoverTrigger>
              <PopoverContent className="w-auto p-0" align="start">
                {kind === "day" && (
                  <Calendar
                    mode="single" selected={picked} defaultMonth={picked ?? today}
                    disabled={{ after: today }} initialFocus
                    onSelect={(d) => d && pick({ kind, date: d })}
                  />
                )}
                {kind === "week" && (
                  <Calendar
                    mode="range" weekStartsOn={WEEK.weekStartsOn}
                    selected={picked ? periodRange({ kind, date: picked }) : undefined}
                    defaultMonth={picked ?? today} disabled={{ after: today }} initialFocus
                    onDayClick={(d, mods) => { if (!mods.disabled) pick({ kind, date: d }); }}
                  />
                )}
                {kind === "month" && <MonthGrid selected={picked} onPick={(d) => pick({ kind, date: d })} />}
              </PopoverContent>
            </Popover>
          );
        })}
      </div>
    </div>
  );
}

function MonthGrid({ selected, onPick }: { selected?: Date; onPick: (d: Date) => void }) {
  const today = new Date();
  const [year, setYear] = useState(() => getYear(selected ?? today));
  const months = Array.from({ length: 12 }, (_, m) => new Date(year, m, 1));
  return (
    <div className="w-64 p-3">
      <div className="mb-2 flex items-center justify-between">
        <button type="button" aria-label="Previous year" className="rounded p-1 hover:bg-muted" onClick={() => setYear((y) => y - 1)}>
          <ChevronLeft className="h-4 w-4" />
        </button>
        <span className="text-sm font-medium">{year}</span>
        <button
          type="button" aria-label="Next year" className="rounded p-1 hover:bg-muted disabled:opacity-30"
          disabled={year >= getYear(today)} onClick={() => setYear((y) => y + 1)}
        >
          <ChevronRight className="h-4 w-4" />
        </button>
      </div>
      <div className="grid grid-cols-3 gap-1.5">
        {months.map((m) => {
          const future = isAfter(m, startOfMonth(today));
          const isSel = !!selected && isSameMonth(selected, m);
          return (
            <button
              key={getMonth(m)} type="button" disabled={future} onClick={() => onPick(m)}
              className={cn(
                "rounded-md py-2 text-sm transition-colors disabled:opacity-30",
                isSel ? "bg-primary text-primary-foreground" : "hover:bg-muted",
                !isSel && isSameMonth(m, today) && "font-medium text-primary",
              )}
            >{format(m, "MMM")}</button>
          );
        })}
      </div>
    </div>
  );
}
