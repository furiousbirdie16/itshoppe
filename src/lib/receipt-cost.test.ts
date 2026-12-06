import { describe, it, expect } from "vitest";
import { addToCosting, averageIn, buildReceiptCostRows, correctWithCargo, landedPerPiece, unitsToCost } from "./receipt-cost";

// The PDU example: rate 9.7, last cargo ₱6.08, 20 on hand bought at ¥11, 50 more at ¥12.
const oldCost = landedPerPiece(11, 9.7, 6.08); // 112.78
const provisional = landedPerPiece(12, 9.7, 6.08); // 122.48

describe("receipt cost", () => {
  it("works out the landed cost from the PO price, rate and last cargo", () => {
    expect(oldCost).toBeCloseTo(112.78);
    expect(provisional).toBeCloseTo(122.48);
  });

  it("averages the new pieces with the stock on hand", () => {
    expect(averageIn(oldCost, 20, 50, provisional)).toBeCloseTo(119.71, 2);
  });

  it("takes the landed cost when nothing is on hand", () => {
    expect(averageIn(oldCost, 0, 50, provisional)).toBeCloseTo(122.48);
    expect(averageIn(oldCost, -3, 50, provisional)).toBeCloseTo(122.48);
  });

  it("costs only pieces not already in the cost", () => {
    expect(unitsToCost({ receivedBefore: 0, receivingNow: 50, costing: null })).toBe(50);
    // 30 received and costed earlier, 20 more now.
    expect(unitsToCost({ receivedBefore: 30, receivingNow: 20, costing: { units: 30, landed: 122.48 } })).toBe(20);
    // Cargo applied before arrival costed the whole order of 50.
    expect(unitsToCost({ receivedBefore: 0, receivingNow: 50, costing: { units: 50, landed: 124.4 } })).toBe(0);
  });

  it("keeps a running landed cost across partial receipts", () => {
    const c = addToCosting(addToCosting(null, 30, 120), 20, 125);
    expect(c.units).toBe(50);
    expect(c.landed).toBeCloseTo(122);
  });
});

describe("correcting with the real cargo", () => {
  const afterReceipt = averageIn(oldCost, 20, 50, provisional); // 119.71
  const real = landedPerPiece(12, 9.7, 8); // 124.40

  it("adds the difference instead of averaging the shipment in again", () => {
    const r = correctWithCargo({ currentCost: afterReceipt, stockNow: 70, ordered: 50, costing: { units: 50, landed: provisional }, landed: real });
    // Same as if ₱8 cargo had been known on receipt: (20 × 112.78 + 50 × 124.40) ÷ 70.
    expect(r.cost).toBeCloseTo((20 * oldCost + 50 * real) / 70, 4);
    expect(r.cost).toBeCloseTo(121.08, 2);
    expect(r.oldUnits).toBe(20);
    expect(r.newUnits).toBe(50);
  });

  it("changes nothing when the cargo is what was used", () => {
    const r = correctWithCargo({ currentCost: afterReceipt, stockNow: 70, ordered: 50, costing: { units: 50, landed: provisional }, landed: provisional });
    expect(r.cost).toBeCloseTo(afterReceipt, 6);
  });

  it("corrects only the shipment's share still on hand, older stock selling first", () => {
    // 10 sold since receipt: all from the older 20, so 50 of the 60 left are from this PO.
    const r = correctWithCargo({ currentCost: afterReceipt, stockNow: 60, ordered: 50, costing: { units: 50, landed: provisional }, landed: real });
    expect(r.cost).toBeCloseTo(afterReceipt + ((real - provisional) * 50) / 60, 6);
  });

  it("averages in the part of the order not received yet", () => {
    // 30 of 50 received and costed; 20 still coming.
    const atReceipt = averageIn(oldCost, 20, 30, provisional);
    const r = correctWithCargo({ currentCost: atReceipt, stockNow: 50, ordered: 50, costing: { units: 30, landed: provisional }, landed: real });
    expect(r.cost).toBeCloseTo((20 * oldCost + 50 * real) / 70, 4);
  });

  it("is safe to apply twice", () => {
    const once = correctWithCargo({ currentCost: afterReceipt, stockNow: 70, ordered: 50, costing: { units: 50, landed: provisional }, landed: real });
    const twice = correctWithCargo({ currentCost: once.cost, stockNow: 70, ordered: 50, costing: { units: 50, landed: real }, landed: real });
    expect(twice.cost).toBeCloseTo(once.cost, 6);
  });

  it("starts from the real landed cost when nothing is on hand", () => {
    const r = correctWithCargo({ currentCost: afterReceipt, stockNow: 0, ordered: 50, costing: { units: 50, landed: provisional }, landed: real });
    expect(r.cost).toBeCloseTo(real);
  });
});

describe("buildReceiptCostRows", () => {
  const items = { pdu: { rmbCost: 11, cargoPerUnit: 6.08, currentCost: oldCost, stockBefore: 20 } };
  const line = { itemId: "pdu", itemName: "PDU (6gang)", qty: 50, received: 0, receiving: 50, unitCost: 12 };

  it("offers the PO price and costs every piece received", () => {
    const [r] = buildReceiptCostRows({ lines: [line], items, costing: {}, costedByCargo: false, currency: "RMB", rate: 9.7 });
    expect(r).toMatchObject({ foreignCost: 12, currentRmb: 11, rmbChanges: true, units: 50, cargoPerUnit: 6.08, stockBefore: 20 });
  });

  it("does not offer an RMB cost for another currency", () => {
    const [r] = buildReceiptCostRows({ lines: [line], items, costing: {}, costedByCargo: false, currency: "USD", rate: 58 });
    expect(r.rmbChanges).toBe(false);
  });

  it("leaves the peso cost when cargo was already applied to the whole order", () => {
    const [r] = buildReceiptCostRows({ lines: [line], items, costing: {}, costedByCargo: true, currency: "RMB", rate: 9.7 });
    expect(r.units).toBe(0);
  });

  it("reuses this PO's cargo on a second partial receipt", () => {
    const [r] = buildReceiptCostRows({
      lines: [{ ...line, received: 30, receiving: 20 }],
      items,
      costing: { pdu: { units: 30, landed: landedPerPiece(12, 9.7, 7) } },
      costedByCargo: false,
      currency: "RMB",
      rate: 9.7,
    });
    expect(r.units).toBe(20);
    expect(r.cargoPerUnit).toBeCloseTo(7);
  });

  it("combines two lines of the same item and skips lines not being received", () => {
    const rows = buildReceiptCostRows({
      lines: [line, { ...line, qty: 50, unitCost: 14 }, { ...line, itemId: null, itemName: "Delivery" }],
      items,
      costing: {},
      costedByCargo: false,
      currency: "RMB",
      rate: 9.7,
    });
    expect(rows).toHaveLength(1);
    expect(rows[0].receiving).toBe(100);
    expect(rows[0].foreignCost).toBeCloseTo(13);
  });
});
