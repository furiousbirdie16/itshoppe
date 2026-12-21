/**
 * The discount on a quotation or invoice line: either a percent ("10%") or
 * pesos off each unit ("50"). Typed into its own box beside Qty and Price.
 *
 * What is saved: unit_price is the price after the discount, so every total,
 * profit and commission figure that reads unit_price stays right as it is.
 * list_price keeps the price before the discount, and discount keeps what was
 * typed, so the line can be shown and edited again as it was entered.
 */

export type DiscountMode = "pct" | "peso";

export interface ParsedDiscount {
  /** Pesos taken off each unit. 0 when there is no discount. */
  perUnit: number;
  /** What is saved in `discount`: "10%", "50", or null for none. */
  saved: string | null;
  /** Why it cannot be used, if it cannot. */
  error?: string;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/** A discount typed as `value` in `mode`, on a unit `price`. */
export function parseDiscount(value: string, mode: DiscountMode, price: number): ParsedDiscount {
  const raw = String(value ?? "").replace(/[,%₱\s]/g, "");
  if (raw === "") return { perUnit: 0, saved: null };
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return { perUnit: 0, saved: null, error: "Discount must be a positive number" };
  if (n === 0) return { perUnit: 0, saved: null };
  if (mode === "pct") {
    if (n > 100) return { perUnit: 0, saved: null, error: "Discount can't be more than 100%" };
    return { perUnit: round2(price * (n / 100)), saved: `${n}%` };
  }
  if (price > 0 && n > price) return { perUnit: 0, saved: null, error: "Discount can't be more than the price" };
  return { perUnit: round2(n), saved: String(n) };
}

/** The price after the discount, never below zero. */
export function netPrice(price: number, value: string, mode: DiscountMode): number {
  const d = parseDiscount(value, mode, price);
  return d.error ? price : Math.max(0, round2(price - d.perUnit));
}

/** A saved line back into the form: its price before discount, and the discount as typed. */
export function loadDiscount(li: { unit_price?: unknown; list_price?: unknown; discount?: unknown }): {
  price: number; value: string; mode: DiscountMode;
} {
  const unit = Number(li.unit_price) || 0;
  const saved = typeof li.discount === "string" ? li.discount.trim() : "";
  if (!saved) return { price: unit, value: "", mode: "pct" };
  const list = Number(li.list_price);
  const price = Number.isFinite(list) && list > 0 ? list : unit;
  return saved.endsWith("%")
    ? { price, value: saved.slice(0, -1), mode: "pct" }
    : { price, value: saved, mode: "peso" };
}

/** "10%" or "₱50.00 off each", for a printed or shown line; "" when none. */
export function discountText(saved: unknown, peso: (n: number) => string): string {
  const s = typeof saved === "string" ? saved.trim() : "";
  if (!s) return "";
  return s.endsWith("%") ? s : peso(Number(s));
}

/** The extra columns a line saves, only when it has a discount (older databases lack them). */
export function discountColumns(price: number, value: string, mode: DiscountMode): { list_price: number; discount: string } | Record<string, never> {
  const d = parseDiscount(value, mode, price);
  return d.saved && !d.error ? { list_price: round2(price), discount: d.saved } : {};
}
