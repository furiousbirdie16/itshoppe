import { useMemo, useState } from "react";
import { ArrowLeft } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { peso } from "@/lib/currency";
import { cn } from "@/lib/utils";
import type { ReceiptCostRow as ApiRow } from "@/lib/landed-cost-api";
import { averageIn, landedPerPiece, type ReceiptCostRow } from "@/lib/receipt-cost";

interface Props {
  rows: ReceiptCostRow[];
  currency: string;
  rate: number;
  pending: boolean;
  onBack: () => void;
  /** Receive, with the cost changes ticked (none when all are unticked). */
  onConfirm: (costs: ApiRow[]) => void;
}

const fmt = (v: number, max = 4) => v.toLocaleString("en-PH", { maximumFractionDigits: max });
const symbol = (c: string) => (c.toUpperCase() === "RMB" ? "¥" : c.toUpperCase() === "USD" ? "$" : `${c} `);

/**
 * Asked when an admin confirms a receipt: update each item's RMB cost to the
 * PO price, and its peso cost to the PO price × rate + the last cargo per
 * piece, averaged with the stock on hand. Both can be left as they are.
 */
export function ReceiptCostReview({ rows, currency, rate, pending, onBack, onConfirm }: Props) {
  const isRmb = currency.toUpperCase() === "RMB";
  const [cargoText, setCargoText] = useState<Record<string, string>>(() =>
    Object.fromEntries(rows.map((r) => [r.itemId, r.cargoPerUnit == null ? "" : String(Number(r.cargoPerUnit.toFixed(4)))])),
  );
  const cargoOf = (r: ReceiptCostRow) => {
    const t = cargoText[r.itemId];
    return t === undefined || t.trim() === "" ? null : Math.max(Number(t) || 0, 0);
  };
  const priced = (r: ReceiptCostRow) => {
    const cargo = cargoOf(r);
    if (cargo === null || r.units <= 0) return null;
    const landed = landedPerPiece(r.foreignCost, rate, cargo);
    return { landed, cost: averageIn(r.currentCost, r.stockBefore, r.units, landed) };
  };

  const [rmbOn, setRmbOn] = useState<Set<string>>(() => new Set(rows.filter((r) => r.rmbChanges).map((r) => r.itemId)));
  const [phpOn, setPhpOn] = useState<Set<string>>(() => new Set(rows.filter((r) => {
    const p = priced(r);
    return p && Math.abs(p.cost - r.currentCost) >= 0.005;
  }).map((r) => r.itemId)));
  const flip = (set: Set<string>, id: string, on: boolean) => {
    const next = new Set(set);
    if (on) next.add(id); else next.delete(id);
    return next;
  };

  const costs = useMemo(() => {
    const out: ApiRow[] = [];
    for (const r of rows) {
      const rmb = isRmb && r.rmbChanges && rmbOn.has(r.itemId);
      const p = phpOn.has(r.itemId) ? priced(r) : null;
      if (!rmb && !p) continue;
      out.push({
        item_id: r.itemId,
        rmb_cost: rmb ? Number(r.foreignCost.toFixed(4)) : null,
        new_cost: p ? Number(p.cost.toFixed(4)) : null,
        units: p ? r.units : null,
        landed: p ? Number(p.landed.toFixed(4)) : null,
      });
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, rmbOn, phpOn, cargoText, isRmb, rate]);

  return (
    <div className="space-y-3">
      <div>
        <p className="text-sm font-medium">Update costs?</p>
        <p className="text-xs text-muted-foreground">
          The new PHP cost uses this PO's price at {fmt(rate)} and the cargo per piece from the last shipment, averaged with the stock on hand.
          When this PO's cargo is applied later, the cost is corrected to it, not counted twice.
        </p>
      </div>

      <div className="max-h-[50vh] space-y-2 overflow-y-auto">
        {rows.map((r) => {
          const p = priced(r);
          const cargo = cargoOf(r);
          return (
            <div key={r.itemId} className="space-y-2 rounded-lg border bg-muted/30 p-3">
              <div className="flex items-baseline justify-between gap-2">
                <p className="min-w-0 truncate text-sm font-medium">{r.itemName}</p>
                <span className="shrink-0 text-xs text-muted-foreground tabular-nums">receiving {fmt(r.receiving, 3)}</span>
              </div>

              {isRmb && (
                r.rmbChanges ? (
                  <label className="flex cursor-pointer items-start gap-2 text-sm">
                    <Checkbox className="mt-0.5" checked={rmbOn.has(r.itemId)} onCheckedChange={(v) => setRmbOn((s) => flip(s, r.itemId, !!v))} />
                    <span>
                      RMB cost <span className="tabular-nums text-muted-foreground">¥{fmt(r.currentRmb)}</span> →{" "}
                      <span className="font-semibold tabular-nums">¥{fmt(r.foreignCost)}</span>
                    </span>
                  </label>
                ) : (
                  <p className="pl-6 text-xs text-muted-foreground">RMB cost stays ¥{fmt(r.currentRmb)} (same as this PO)</p>
                )
              )}

              {r.units <= 0 ? (
                <p className="pl-6 text-xs text-muted-foreground">PHP cost already includes this PO (its cargo was applied).</p>
              ) : (
                <div className="space-y-1.5">
                  <label className={cn("flex items-start gap-2 text-sm", p ? "cursor-pointer" : "cursor-not-allowed")}>
                    <Checkbox
                      className="mt-0.5"
                      disabled={!p}
                      checked={!!p && phpOn.has(r.itemId)}
                      onCheckedChange={(v) => setPhpOn((s) => flip(s, r.itemId, !!v))}
                    />
                    <span>
                      PHP cost <span className="tabular-nums text-muted-foreground">{peso(r.currentCost)}</span> →{" "}
                      <span className="font-semibold tabular-nums">{p ? peso(p.cost) : "—"}</span>
                    </span>
                  </label>
                  <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1 pl-6 text-xs text-muted-foreground">
                    <span className="tabular-nums">{symbol(currency)}{fmt(r.foreignCost)} × {fmt(rate)} + cargo ₱</span>
                    <Input
                      type="number"
                      inputMode="decimal"
                      step="any"
                      min={0}
                      value={cargoText[r.itemId] ?? ""}
                      onChange={(e) => {
                        const text = e.target.value;
                        setCargoText((m) => ({ ...m, [r.itemId]: text }));
                        // Typing a cargo figure is a choice to update the cost.
                        if (text.trim() !== "") setPhpOn((s) => flip(s, r.itemId, true));
                      }}
                      className="h-7 w-20 px-2 text-xs tabular-nums"
                      placeholder="0.00"
                      aria-label={`Cargo per piece for ${r.itemName}`}
                    />
                    <span>/ pc{p ? ` = ${peso(p.landed)}` : ""}</span>
                    <span className="basis-full">
                      {cargo === null
                        ? "No cargo cost yet — enter an estimate, or leave it and apply this PO's cargo later."
                        : r.stockBefore > 0
                          ? `averaged with ${fmt(r.stockBefore, 3)} on hand`
                          : "nothing on hand, so this is the new cost"}
                    </span>
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>

      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:items-center sm:justify-between">
        <Button variant="ghost" size="sm" className="h-9" onClick={onBack} disabled={pending}>
          <ArrowLeft className="mr-1 h-3.5 w-3.5" /> Back
        </Button>
        <Button size="sm" className="h-9" onClick={() => onConfirm(costs)} disabled={pending}>
          {pending ? "Receiving…" : costs.length ? `Receive & update ${costs.length} cost${costs.length === 1 ? "" : "s"}` : "Receive, keep costs"}
        </Button>
      </div>
    </div>
  );
}

export default ReceiptCostReview;
