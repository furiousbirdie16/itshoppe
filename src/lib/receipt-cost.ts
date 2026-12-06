/**
 * Costs set when an overseas PO is received, before its cargo bill is in.
 *
 * On receipt the new pieces are costed at the PO price × rate plus the cargo
 * per piece from the last shipment, and averaged with the stock on hand. What
 * was used is remembered per PO and item (units and landed cost per piece),
 * so that when the real cargo is applied later the cost is corrected by the
 * difference, not averaged in a second time.
 *
 * Pure, so the arithmetic can be checked without a database.
 */

const num = (n: unknown) => (Number.isFinite(Number(n)) ? Number(n) : 0);

/** Units of one PO already reflected in an item's cost, and at what landed cost each. */
export interface PoItemCosting {
  units: number;
  landed: number;
}

/** Landed cost per piece: goods at the PO's rate plus cargo per piece. */
export function landedPerPiece(foreignCost: number, rate: number, cargoPerUnit: number): number {
  return Math.max(num(foreignCost), 0) * (num(rate) > 0 ? num(rate) : 1) + Math.max(num(cargoPerUnit), 0);
}

/**
 * The cost once `units` pieces at `landed` each join `stockBefore` pieces at
 * `currentCost`. With nothing on hand, or no cost to average with, it is the
 * landed cost.
 */
export function averageIn(currentCost: number, stockBefore: number, units: number, landed: number): number {
  const before = Math.max(num(stockBefore), 0);
  const current = num(currentCost);
  const u = Math.max(num(units), 0);
  if (u === 0) return current;
  if (before === 0 || current <= 0) return num(landed);
  return (before * current + u * num(landed)) / (before + u);
}

/**
 * Pieces of this receipt that still need costing. Some may already be in the
 * cost: a cargo bill applied before the goods arrived costs the whole order.
 */
export function unitsToCost(p: { receivedBefore: number; receivingNow: number; costing: PoItemCosting | null }): number {
  const now = Math.max(num(p.receivingNow), 0);
  const costed = Math.max(num(p.costing?.units), 0);
  const after = Math.max(num(p.receivedBefore), 0) + now;
  return Math.min(now, Math.max(after - costed, 0));
}

/** The PO's costing once `units` more pieces at `landed` each are in. */
export function addToCosting(costing: PoItemCosting | null, units: number, landed: number): PoItemCosting {
  const u0 = Math.max(num(costing?.units), 0);
  const u = Math.max(num(units), 0);
  const total = u0 + u;
  if (total === 0) return { units: 0, landed: num(landed) };
  return { units: total, landed: (u0 * num(costing?.landed) + u * num(landed)) / total };
}

/**
 * The cost once a shipment's real landed cost replaces the one used on
 * receipt.
 *
 * The pieces already costed are corrected by the difference, as a share of
 * the stock on hand. Pieces sold since are taken to have come from older
 * stock first, as in `weightedAverageCost`, so the share is
 * min(costed, stock) ÷ stock. Pieces of the order not yet costed (not
 * received yet) are then averaged in as on the way.
 *
 * @param stockNow the branch's stock right now (the costed pieces received are in it)
 * @param ordered  pieces on the PO for this item
 */
export function correctWithCargo(p: {
  currentCost: number;
  stockNow: number;
  ordered: number;
  costing: PoItemCosting;
  landed: number;
}): { cost: number; oldUnits: number; newUnits: number } {
  const stock = Math.max(num(p.stockNow), 0);
  const landed = num(p.landed);
  const costed = Math.max(num(p.costing.units), 0);
  const stillComing = Math.max(Math.max(num(p.ordered), 0) - costed, 0);
  const onHandFromPo = Math.min(costed, stock);

  let cost = num(p.currentCost);
  if (stock > 0 && cost > 0) {
    cost += ((landed - num(p.costing.landed)) * onHandFromPo) / stock;
  } else {
    // Nothing on hand to correct: the next pieces start from this shipment.
    cost = landed;
  }
  cost = averageIn(cost, stock, stillComing, landed);
  return { cost, oldUnits: Math.max(stock - onHandFromPo, 0), newUnits: onHandFromPo + stillComing };
}

export interface ReceiptLine {
  itemId: string | null;
  itemName: string;
  /** Pieces ordered on the line. */
  qty: number;
  /** Pieces received before this receipt. */
  received: number;
  /** Pieces being received now. */
  receiving: number;
  /** Unit cost in the order's currency. */
  unitCost: number;
}

export interface ReceiptItemInfo {
  /** The item's RMB cost now (0 when unset). */
  rmbCost: number;
  /** Cargo per piece from the last shipment; null when there has not been one. */
  cargoPerUnit: number | null;
  /** Peso cost at the receiving branch. */
  currentCost: number;
  /** Stock at the receiving branch before this receipt. */
  stockBefore: number;
}

export interface ReceiptCostRow {
  itemId: string;
  itemName: string;
  receiving: number;
  /** PO price, quantity-weighted across the item's lines. */
  foreignCost: number;
  currentRmb: number;
  /** The RMB cost would change (RMB orders only). */
  rmbChanges: boolean;
  /** Pieces whose cost goes into the peso cost now; 0 when already costed. */
  units: number;
  /** Cargo per piece to start from: what this PO used before, else the last shipment's. Null when unknown. */
  cargoPerUnit: number | null;
  currentCost: number;
  stockBefore: number;
}

/**
 * One row per item being received: what its RMB cost would become, and how
 * many pieces join its peso cost. Lines of the same item are combined.
 *
 * @param costing     what each item's cost already holds of this PO
 * @param costedByCargo the PO's cargo was applied before receipt tracking:
 *                      treat its whole order as already costed
 */
export function buildReceiptCostRows(p: {
  lines: ReceiptLine[];
  items: Record<string, ReceiptItemInfo>;
  costing: Record<string, PoItemCosting>;
  costedByCargo: boolean;
  currency: string;
  rate: number;
}): ReceiptCostRow[] {
  const byItem = new Map<string, ReceiptLine[]>();
  for (const l of p.lines) {
    if (!l.itemId || !p.items[l.itemId]) continue;
    byItem.set(l.itemId, [...(byItem.get(l.itemId) || []), l]);
  }
  const isRmb = String(p.currency || "").toUpperCase() === "RMB";
  const rate = num(p.rate) > 0 ? num(p.rate) : 1;
  const rows: ReceiptCostRow[] = [];
  for (const [itemId, group] of byItem) {
    const receiving = group.reduce((s, l) => s + Math.max(num(l.receiving), 0), 0);
    if (receiving <= 0) continue;
    const ordered = group.reduce((s, l) => s + Math.max(num(l.qty), 0), 0);
    const receivedBefore = group.reduce((s, l) => s + Math.max(num(l.received), 0), 0);
    const foreignCost = ordered > 0
      ? group.reduce((s, l) => s + num(l.unitCost) * Math.max(num(l.qty), 0), 0) / ordered
      : num(group[0].unitCost);
    const info = p.items[itemId];
    const costing = p.costing[itemId] ?? (p.costedByCargo ? { units: ordered, landed: 0 } : null);
    const units = unitsToCost({ receivedBefore, receivingNow: receiving, costing });
    const fromThisPo = costing && costing.units > 0 && costing.landed > 0
      ? Math.max(costing.landed - foreignCost * rate, 0)
      : null;
    rows.push({
      itemId,
      itemName: group[0].itemName,
      receiving,
      foreignCost,
      currentRmb: num(info.rmbCost),
      rmbChanges: isRmb && foreignCost > 0 && Math.abs(foreignCost - num(info.rmbCost)) >= 0.0001,
      units,
      cargoPerUnit: fromThisPo ?? (info.cargoPerUnit == null ? null : num(info.cargoPerUnit)),
      currentCost: num(info.currentCost),
      stockBefore: num(info.stockBefore),
    });
  }
  return rows.sort((a, b) => a.itemName.localeCompare(b.itemName));
}
