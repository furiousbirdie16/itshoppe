/**
 * The logic behind Quick Add and the foreign-currency cash-in: which payees to
 * offer as one-tap buttons, the shortcuts saved on this device, and how one
 * cash-in paid from several banks splits into transfers.
 */
import type { CashTransaction } from "@/types/database";

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

// ---------------------------------------------------------------------------
// Shortcuts
// ---------------------------------------------------------------------------

/** What a one-tap button fills in. The amount is optional: most bills vary. */
export interface Shortcut {
  payee: string;
  category: string;
  direction: "in" | "out";
  account_id: string;
  amount?: number;
}

export interface FrequentShortcut extends Shortcut { uses: number }

const shortcutKey = (s: Pick<Shortcut, "payee" | "category" | "direction" | "account_id">) =>
  [s.account_id, s.direction, s.payee.trim().toLowerCase(), s.category.trim().toLowerCase()].join("|");

/**
 * The payees typed most often, newest-first on ties. Transfers and invoice
 * payments are left out: those are recorded elsewhere, never typed in here.
 */
export function frequentShortcuts(
  txns: Pick<CashTransaction, "payee" | "category" | "direction" | "account_id" | "transfer_group_id" | "source_invoice_id" | "txn_date">[],
  limit = 10,
): FrequentShortcut[] {
  const seen = new Map<string, FrequentShortcut & { last: string }>();
  for (const t of txns) {
    if (t.transfer_group_id || t.source_invoice_id) continue;
    const payee = (t.payee || "").trim();
    if (!payee) continue;
    const s = { payee, category: (t.category || "").trim(), direction: t.direction, account_id: t.account_id };
    const key = shortcutKey(s);
    const had = seen.get(key);
    if (had) { had.uses += 1; if (t.txn_date > had.last) had.last = t.txn_date; }
    else seen.set(key, { ...s, uses: 1, last: t.txn_date });
  }
  return [...seen.values()]
    .filter((s) => s.uses >= 2)
    .sort((a, b) => b.uses - a.uses || b.last.localeCompare(a.last))
    .slice(0, limit)
    .map(({ last: _last, ...s }) => s);
}

const STORAGE_KEY = "itshoppe.quick-add.shortcuts";

/** Shortcuts saved on this device, in the order they were saved. */
export function loadShortcuts(): Shortcut[] {
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) || "[]");
    return Array.isArray(raw) ? raw.filter((s) => s && typeof s.payee === "string" && s.account_id) : [];
  } catch {
    return [];
  }
}

/** Adds or replaces (same account, direction, payee and category) a saved shortcut. */
export function saveShortcut(list: Shortcut[], s: Shortcut): Shortcut[] {
  const key = shortcutKey(s);
  const next = [...list.filter((x) => shortcutKey(x) !== key), s];
  localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  return next;
}

export function removeShortcut(list: Shortcut[], s: Shortcut): Shortcut[] {
  const key = shortcutKey(s);
  const next = list.filter((x) => shortcutKey(x) !== key);
  localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  return next;
}

export const sameShortcut = (a: Shortcut, b: Shortcut) => shortcutKey(a) === shortcutKey(b);

// ---------------------------------------------------------------------------
// Foreign-currency cash-in paid from one or more banks
// ---------------------------------------------------------------------------

export interface CashInSource { account_id: string; php: number }
export interface CashInLeg { account_id: string; php: number; foreign: number }

/** PHP a foreign amount costs at a rate, to the centavo. */
export const phpFor = (foreign: number, rate: number) => round2(foreign * rate);

/**
 * Splits a cash-in into one transfer per bank. Each bank's share of the
 * foreign amount is in proportion to the pesos it sent; the last bank takes
 * whatever rounding leaves, so the shares always add up to exactly what was
 * bought. Throws, in words for the user, when the pesos do not add up.
 */
export function splitCashIn(foreignTotal: number, rate: number, sources: CashInSource[]): CashInLeg[] {
  if (!(foreignTotal > 0)) throw new Error("Enter the amount bought");
  if (!(rate > 0)) throw new Error("Enter the rate");
  const used = sources.filter((s) => s.account_id || s.php);
  if (!used.length) throw new Error("Pick the bank the pesos came from");
  if (used.some((s) => !s.account_id)) throw new Error("Pick a bank for every amount");
  if (used.some((s) => !(s.php > 0))) throw new Error("Each bank needs an amount more than 0");
  if (new Set(used.map((s) => s.account_id)).size !== used.length) throw new Error("A bank is listed twice");
  const phpTotal = phpFor(foreignTotal, rate);
  const sent = round2(used.reduce((sum, s) => sum + s.php, 0));
  if (Math.abs(sent - phpTotal) >= 0.01) {
    const diff = round2(phpTotal - sent);
    throw new Error(diff > 0 ? `₱${diff.toLocaleString()} still to assign to a bank` : `₱${(-diff).toLocaleString()} more than the total`);
  }
  let left = foreignTotal;
  return used.map((s, i) => {
    const foreign = i === used.length - 1 ? round2(left) : round2((s.php / phpTotal) * foreignTotal);
    left -= foreign;
    return { account_id: s.account_id, php: round2(s.php), foreign };
  });
}
