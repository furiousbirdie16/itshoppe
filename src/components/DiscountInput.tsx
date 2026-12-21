/**
 * The discount box on a quotation or invoice line: blank until used, typed
 * like Qty and Price, with a % / ₱ switch at its right edge. % takes a
 * percent of the price; ₱ takes pesos off each unit.
 */
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import type { DiscountMode } from "@/lib/line-discount";

export function DiscountInput({
  value, mode, onChange, invalid, className,
}: {
  value: string;
  mode: DiscountMode;
  onChange: (value: string, mode: DiscountMode) => void;
  invalid?: boolean;
  className?: string;
}) {
  return (
    <div className={cn("relative", className)}>
      <Input
        type="number" inputMode="decimal" step="any" min={0}
        value={value}
        onChange={(e) => onChange(e.target.value, mode)}
        className={cn("h-9 pr-8 text-sm numeric-field", invalid && "border-destructive focus-visible:ring-destructive")}
        placeholder="Disc."
        aria-label={mode === "pct" ? "Discount, percent" : "Discount, pesos off each"}
      />
      <button
        type="button"
        onClick={() => onChange(value, mode === "pct" ? "peso" : "pct")}
        title={mode === "pct" ? "Percent off. Tap for pesos off each unit" : "Pesos off each unit. Tap for percent"}
        aria-label={mode === "pct" ? "Switch discount to pesos" : "Switch discount to percent"}
        className="absolute inset-y-1 right-1 w-6 rounded text-xs font-semibold text-muted-foreground hover:bg-muted hover:text-foreground"
      >{mode === "pct" ? "%" : "₱"}</button>
    </div>
  );
}
