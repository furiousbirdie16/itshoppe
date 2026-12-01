/**
 * Reading a sheet of bank or cash lines for bulk upload.
 *
 * Columns (any order, matched by name): Date, Account, then either
 * In/Out + Amount, or separate Inflow and Outflow columns the way a bank
 * statement has them (Deposit / Withdrawal, Credit / Debit); then Category,
 * Payee, Reference, Notes, and FX Rate (PHP per 1 unit, needed for money
 * coming into a foreign-currency account).
 */
import { sheetDate, type Cell } from "@/lib/payables-upload";

export interface CashUploadRow {
  /** Row number in the sheet, for pointing at it. */
  line: number;
  txn_date: string | null;
  account_id: string | null;
  account_label: string;
  direction: "in" | "out" | null;
  amount: number;
  fx_rate: number | null;
  category: string;
  payee: string;
  reference: string;
  notes: string;
  valid: boolean;
  error?: string;
  /** Already in the ledger: left out, not an error. */
  duplicate?: boolean;
}

export interface UploadAccount { id: string; name: string; foreign: boolean }

const norm = (v: Cell) => String(v ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

const COLUMNS = {
  date: ["date", "txn date", "transaction date", "posting date", "value date"],
  account: ["account", "bank", "bank account", "account name"],
  direction: ["in out", "in or out", "direction", "type", "flow"],
  amount: ["amount"],
  inflow: ["inflow", "in", "deposit", "deposits", "credit", "credits", "money in"],
  outflow: ["outflow", "out", "withdrawal", "withdrawals", "debit", "debits", "money out"],
  category: ["category"],
  payee: ["payee", "payee source", "source", "payee or source", "description", "particulars"],
  reference: ["reference", "ref", "ref no", "reference no", "reference number", "check no", "or no"],
  notes: ["notes", "remarks", "memo"],
  fx: ["fx rate", "rate", "php rate", "exchange rate"],
} as const;
type Key = keyof typeof COLUMNS;

export const CASH_TEMPLATE_HEADERS = ["Date", "Account", "In/Out", "Amount", "Category", "Payee", "Reference", "Notes", "FX Rate"];

const money = (v: Cell) => {
  if (typeof v === "number") return v;
  const s = String(v ?? "").trim();
  if (!s) return 0;
  const n = Number(s.replace(/,/g, "").replace(/[^\d.-]/g, ""));
  return Number.isFinite(n) ? n : NaN;
};

function directionOf(v: Cell): "in" | "out" | null {
  const s = norm(v);
  if (["in", "inflow", "deposit", "credit", "received", "receive", "+"].includes(s)) return "in";
  if (["out", "outflow", "withdrawal", "withdraw", "debit", "paid", "payment", "-"].includes(s)) return "out";
  return null;
}

/** How a line is matched against what is already in the ledger. */
export const cashKey = (accountId: string, date: string, direction: string, amount: number, reference: string) =>
  `${accountId}|${date}|${direction}|${Math.round(amount * 100)}|${norm(reference)}`;

export function parseCashSheet(
  sheet: Cell[][],
  accounts: UploadAccount[],
  /** Lines already in the ledger, cashKey → how many. Each one found covers one sheet row. */
  existing: Map<string, number>,
  /** Used when a row has no Account column or it is blank (the account the page is filtered to). */
  defaultAccountId: string | null,
): CashUploadRow[] | null {
  const headerAt = sheet.findIndex((r) => {
    const n = r.map(norm);
    return n.some((c) => (COLUMNS.date as readonly string[]).includes(c))
      && n.some((c) => [...COLUMNS.amount, ...COLUMNS.inflow, ...COLUMNS.outflow].includes(c as never));
  });
  if (headerAt < 0) return null;
  const names = sheet[headerAt].map(norm);
  const ix = {} as Record<Key, number>;
  for (const k of Object.keys(COLUMNS) as Key[]) ix[k] = names.findIndex((n) => (COLUMNS[k] as readonly string[]).includes(n));
  const get = (row: Cell[], k: Key) => (ix[k] >= 0 ? row[ix[k]] : "");
  const text = (row: Cell[], k: Key) => String(get(row, k) ?? "").trim();
  const accountByName = new Map(accounts.map((a) => [norm(a.name), a]));
  const accountById = new Map(accounts.map((a) => [a.id, a]));
  const left = new Map(existing);

  const out: CashUploadRow[] = [];
  sheet.slice(headerAt + 1).forEach((row, i) => {
    if (!row.some((c) => String(c ?? "").trim())) return;
    const accountLabel = text(row, "account");
    const account = accountLabel
      ? accountByName.get(norm(accountLabel)) ?? null
      : defaultAccountId ? accountById.get(defaultAccountId) ?? null : null;
    const dateRaw = get(row, "date");
    const date = sheetDate(dateRaw);

    // Either In/Out + Amount, or an Inflow and an Outflow column.
    let direction: "in" | "out" | null = null;
    let amount = NaN;
    if (ix.amount >= 0) {
      const a = money(get(row, "amount"));
      direction = ix.direction >= 0 ? directionOf(get(row, "direction")) : null;
      // No In/Out column: a minus sign means money out.
      if (ix.direction < 0 && Number.isFinite(a) && a !== 0) direction = a < 0 ? "out" : "in";
      amount = Math.abs(a);
    }
    if (direction === null && (ix.inflow >= 0 || ix.outflow >= 0)) {
      const inn = ix.inflow >= 0 ? money(get(row, "inflow")) : 0;
      const outt = ix.outflow >= 0 ? money(get(row, "outflow")) : 0;
      if (Number.isFinite(inn) && Math.abs(inn) > 0 && !(Math.abs(outt) > 0)) { direction = "in"; amount = Math.abs(inn); }
      else if (Number.isFinite(outt) && Math.abs(outt) > 0 && !(Math.abs(inn) > 0)) { direction = "out"; amount = Math.abs(outt); }
      else if (Math.abs(inn) > 0 && Math.abs(outt) > 0) amount = -1;
    }
    const fxRaw = text(row, "fx");
    const fx = fxRaw ? money(fxRaw) : null;
    const reference = text(row, "reference");

    let error: string | undefined;
    if (!date) error = String(dateRaw ?? "").trim() ? "Date not readable" : "No date";
    else if (!account) error = accountLabel ? `No account named "${accountLabel}"` : "No account (add an Account column, or filter the page to one account)";
    else if (amount === -1) error = "Has both an inflow and an outflow";
    else if (!direction) error = ix.direction >= 0 && text(row, "direction") ? `In/Out not readable: "${text(row, "direction")}"` : "Say whether it is In or Out";
    else if (!Number.isFinite(amount) || amount <= 0) error = "Amount must be more than 0";
    else if (fx !== null && (!Number.isFinite(fx) || fx <= 0)) error = "FX rate not readable";
    else if (account.foreign && direction === "in" && !fx) error = "Foreign account: add the FX Rate (PHP per 1 unit)";

    let duplicate = false;
    if (!error && account && date && direction) {
      const key = cashKey(account.id, date, direction, amount, reference);
      const n = left.get(key) ?? 0;
      if (n > 0) { duplicate = true; left.set(key, n - 1); }
    }

    out.push({
      line: headerAt + i + 2,
      txn_date: date,
      account_id: account?.id ?? null,
      account_label: account?.name ?? accountLabel,
      direction,
      amount: Number.isFinite(amount) && amount > 0 ? amount : 0,
      fx_rate: account?.foreign && direction === "in" ? fx : null,
      category: text(row, "category"),
      payee: text(row, "payee"),
      reference,
      notes: text(row, "notes"),
      valid: !error && !duplicate,
      error: error ?? (duplicate ? "Already in the ledger" : undefined),
      duplicate,
    });
  });
  return out;
}
