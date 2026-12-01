import { describe, it, expect } from "vitest";
import { parseCashSheet, cashKey } from "./cash-upload";

const accounts = [
  { id: "bdo", name: "BDO", foreign: false },
  { id: "usd", name: "Wise USD", foreign: true },
];

describe("parseCashSheet", () => {
  it("reads In/Out + Amount rows", () => {
    const rows = parseCashSheet([
      ["Date", "Account", "In/Out", "Amount", "Category", "Payee", "Reference", "Notes"],
      ["2026-11-20", "BDO", "Out", "1,250.50", "Utilities", "Meralco", "OR-1", ""],
      ["11/21/2026", "bdo", "in", 5000, "", "Customer", "", "deposit"],
    ], accounts, new Map(), null)!;
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ txn_date: "2026-11-20", account_id: "bdo", direction: "out", amount: 1250.5, category: "Utilities", payee: "Meralco", valid: true });
    expect(rows[1]).toMatchObject({ txn_date: "2026-11-21", direction: "in", amount: 5000, valid: true });
  });

  it("reads bank-statement Deposit / Withdrawal columns and uses the filtered account", () => {
    const rows = parseCashSheet([
      ["Date", "Description", "Withdrawal", "Deposit"],
      ["2026-11-20", "ATM", "2,000.00", ""],
      ["2026-11-21", "Transfer in", "", "3,000.00"],
      ["2026-11-22", "Both", "1", "1"],
    ], accounts, new Map(), "bdo")!;
    expect(rows[0]).toMatchObject({ account_id: "bdo", direction: "out", amount: 2000, payee: "ATM", valid: true });
    expect(rows[1]).toMatchObject({ direction: "in", amount: 3000, valid: true });
    expect(rows[2]).toMatchObject({ valid: false, error: "Has both an inflow and an outflow" });
  });

  it("a minus amount with no In/Out column is money out", () => {
    const rows = parseCashSheet([["Date", "Amount"], ["2026-11-20", "-150"]], accounts, new Map(), "bdo")!;
    expect(rows[0]).toMatchObject({ direction: "out", amount: 150, valid: true });
  });

  it("flags problems", () => {
    const rows = parseCashSheet([
      ["Date", "Account", "In/Out", "Amount", "FX Rate"],
      ["", "BDO", "In", 1, ""],
      ["2026-11-20", "Nope", "In", 1, ""],
      ["2026-11-20", "BDO", "sideways", 1, ""],
      ["2026-11-20", "BDO", "In", 0, ""],
      ["2026-11-20", "Wise USD", "In", 100, ""],
      ["2026-11-20", "Wise USD", "In", 100, "58.2"],
    ], accounts, new Map(), null)!;
    expect(rows.map((r) => r.error)).toEqual([
      "No date",
      'No account named "Nope"',
      'In/Out not readable: "sideways"',
      "Amount must be more than 0",
      "Foreign account: add the FX Rate (PHP per 1 unit)",
      undefined,
    ]);
    expect(rows[5].fx_rate).toBe(58.2);
  });

  it("each line already in the ledger covers one sheet row", () => {
    const existing = new Map([[cashKey("bdo", "2026-11-20", "out", 100, ""), 1]]);
    const rows = parseCashSheet([
      ["Date", "Account", "In/Out", "Amount"],
      ["2026-11-20", "BDO", "Out", 100],
      ["2026-11-20", "BDO", "Out", 100],
    ], accounts, existing, null)!;
    expect(rows[0]).toMatchObject({ duplicate: true, valid: false });
    expect(rows[1]).toMatchObject({ duplicate: false, valid: true });
  });

  it("no header row found", () => {
    expect(parseCashSheet([["Foo", "Bar"]], accounts, new Map(), null)).toBeNull();
  });
});
