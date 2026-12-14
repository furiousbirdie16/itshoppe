import { describe, expect, it } from "vitest";
import { frequentShortcuts, splitCashIn } from "./quick-add";

describe("splitCashIn", () => {
  it("one bank pays for all of it", () => {
    expect(splitCashIn(10000, 9.6, [{ account_id: "bdo", php: 96000 }])).toEqual([
      { account_id: "bdo", php: 96000, foreign: 10000 },
    ]);
  });

  it("splits by pesos sent, adding up to exactly the amount bought", () => {
    const legs = splitCashIn(10000, 9.6, [{ account_id: "bdo", php: 50000 }, { account_id: "bpi", php: 46000 }]);
    expect(legs).toEqual([
      { account_id: "bdo", php: 50000, foreign: 5208.33 },
      { account_id: "bpi", php: 46000, foreign: 4791.67 },
    ]);
    expect(legs.reduce((s, l) => s + l.foreign, 0)).toBeCloseTo(10000, 6);
  });

  it("refuses pesos that do not add up", () => {
    expect(() => splitCashIn(10000, 9.6, [{ account_id: "bdo", php: 50000 }])).toThrow(/46,000 still to assign/);
    expect(() => splitCashIn(10000, 9.6, [{ account_id: "bdo", php: 97000 }])).toThrow(/more than the total/);
  });

  it("refuses a bank listed twice or left blank", () => {
    expect(() => splitCashIn(10000, 9.6, [{ account_id: "bdo", php: 48000 }, { account_id: "bdo", php: 48000 }])).toThrow(/twice/);
    expect(() => splitCashIn(10000, 9.6, [{ account_id: "", php: 96000 }])).toThrow(/Pick a bank/);
  });
});

describe("frequentShortcuts", () => {
  const t = (payee: string, txn_date: string, extra: Record<string, unknown> = {}) => ({
    payee, category: "Supplies", direction: "out" as const, account_id: "bdo",
    transfer_group_id: null, source_invoice_id: null, txn_date, ...extra,
  });

  it("ranks payees by how often they were typed, ignoring one-offs, transfers and invoice payments", () => {
    const list = frequentShortcuts([
      t("Ace Hardware", "2026-12-01"), t("ace hardware ", "2026-12-05"), t("Ace Hardware", "2026-12-09"),
      t("Meralco", "2026-11-10"), t("Meralco", "2026-12-10"),
      t("One-off", "2026-12-11"),
      t("To BPI", "2026-12-11", { transfer_group_id: "g" }), t("To BPI", "2026-12-12", { transfer_group_id: "g2" }),
      t("Customer", "2026-12-11", { source_invoice_id: "i" }), t("Customer", "2026-12-12", { source_invoice_id: "i2" }),
    ]);
    expect(list.map((s) => [s.payee, s.uses])).toEqual([["Ace Hardware", 3], ["Meralco", 2]]);
  });
});
