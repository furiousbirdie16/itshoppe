import { supabase } from "@/integrations/supabase/client";

export interface StockCheckLine {
  item_id: string | null;
  item_name?: string | null;
  variation_id?: string | null;
  quantity: number;
}

export interface Shortage {
  itemId: string;
  name: string;
  sku?: string | null;
  /** In the warehouse, in the same units, when only the store was counted: what a transfer could bring over. */
  inWarehouse?: number;
  available: number; // base units available at store
  needed: number;   // base units required by this line(s)
  shortBy: number;  // needed - available (>0)
  unit: string;
  /** For a cut item: the store count as whole rolls plus the open roll. */
  rolls?: { whole: number; open: number };
  /** When the warehouse was counted too: how much of `available` is in each. */
  split?: { store: number; warehouse: number };
}

/**
 * Check store-stock availability for a set of sale lines.
 *
 * IMPORTANT: cut variations (e.g. "CAT6 Outdoor m") sell in BASE units (meters)
 * but the parent item.store_quantity is counted in STOCK units (rolls). We must
 * convert the parent's stock into base units before comparing, otherwise selling
 * 80 m from a 5-roll parent would falsely report "5 available, 80 needed".
 *
 * Available base units for a cut-capable item =
 *   store_quantity * units_per_stock + open_roll_remaining
 *
 * For pack variations (or non-variation lines), items are compared in whole units
 * directly against store_quantity.
 */
export const checkStoreStock = async (
  lines: StockCheckLine[],
  branchId?: string | null,
  /**
   * Count the warehouse too. A sale takes from the store, and when the store
   * runs out the rest is carried over from the warehouse (see the shortage
   * card), so what the branch can sell is both together.
   */
  opts: { includeWarehouse?: boolean } = {},
): Promise<Shortage[]> => {
  const valid = lines.filter((l) => l.item_id && Number(l.quantity) > 0);
  if (valid.length === 0) return [];

  const itemIds = Array.from(new Set(valid.map((l) => l.item_id as string)));
  const variationIds = Array.from(
    new Set(valid.map((l) => l.variation_id).filter(Boolean) as string[]),
  );

  let stockQ = (supabase as any)
    .from("item_branch_stock")
    .select("item_id, branch_id, store_quantity, warehouse_quantity, units_per_stock, open_roll_remaining")
    .in("item_id", itemIds);
  if (branchId) stockQ = stockQ.eq("branch_id", branchId);

  const [{ data: items }, { data: variations }, { data: branchStock }] = await Promise.all([
    (supabase as any)
      .from("items")
      .select("id, name, sku, base_unit, units_per_stock")
      .in("id", itemIds),
    variationIds.length > 0
      ? (supabase as any)
          .from("item_variations")
          .select("id, item_id, factor, type, name")
          .in("id", variationIds)
      : Promise.resolve({ data: [] as any[] }),
    stockQ,
  ]);

  // Aggregate branch stock per item (single branch, or all branches when none selected).
  const stockMap = new Map<string, { store: number; wh: number; ups: number; open: number }>();
  for (const row of ((branchStock as any[]) || [])) {
    const prev = stockMap.get(row.item_id) || { store: 0, wh: 0, ups: 0, open: 0 };
    stockMap.set(row.item_id, {
      store: prev.store + Number(row.store_quantity || 0),
      wh: prev.wh + Number(row.warehouse_quantity || 0),
      ups: Number(row.units_per_stock || 0) || prev.ups,
      open: prev.open + Number(row.open_roll_remaining || 0),
    });
  }


  const itemMap = new Map<string, any>(((items as any[]) || []).map((i) => [i.id, i]));
  const varMap = new Map<string, any>(((variations as any[]) || []).map((v) => [v.id, v]));

  // Aggregate base-unit demand per item, and track whether any demand for this
  // item involved a cut variation (so we know to convert available to base units).
  const demand = new Map<string, number>();
  const cutMode = new Map<string, boolean>();

  for (const l of valid) {
    const itemId = l.item_id as string;
    let baseUnits = Number(l.quantity);
    let isCut = false;
    if (l.variation_id) {
      const v = varMap.get(l.variation_id);
      if (v) {
        baseUnits = Number(v.factor || 1) * Number(l.quantity);
        isCut = v.type === "cut";
      }
    }
    demand.set(itemId, (demand.get(itemId) || 0) + baseUnits);
    if (isCut) cutMode.set(itemId, true);

    // Diagnostic log to make future variation/inventory bugs easier to trace.
    const it = itemMap.get(itemId);
    const v = l.variation_id ? varMap.get(l.variation_id) : null;
    // eslint-disable-next-line no-console
    console.debug("[stockCheck]", {
      item: it?.name,
      itemId,
      variation: v?.name || null,
      variationId: l.variation_id || null,
      variationType: v?.type || null,
      factor: v?.factor ?? null,
      lineQty: l.quantity,
      baseUnitsNeeded: baseUnits,
      unit: it?.base_unit || (v?.type === "cut" ? "m" : "pcs"),
    });
  }

  const shortages: Shortage[] = [];
  for (const [itemId, needed] of demand.entries()) {
    const it = itemMap.get(itemId);
    if (!it) continue;

    const bs = stockMap.get(itemId);
    const storeQty = Number(bs?.store || 0);
    const whQty = opts.includeWarehouse ? Number(bs?.wh || 0) : 0;
    const ups = Number(bs?.ups || it.units_per_stock || 1);
    const openRem = Number(bs?.open || 0);
    const perStock = cutMode.get(itemId) ? (ups > 0 ? ups : 1) : 1;

    // For cut-mode items, convert stock into base units (meters).
    const storeBase = storeQty * perStock + (cutMode.get(itemId) ? openRem : 0);
    const whBase = whQty * perStock;
    const available = storeBase + whBase;

    if (available < needed) {
      shortages.push({
        itemId,
        name: it.name,
        sku: it.sku ?? null,
        ...(opts.includeWarehouse ? {} : { inWarehouse: Number(bs?.wh || 0) * perStock }),
        available,
        needed,
        shortBy: needed - available,
        // A cut sale is counted in metres. The item's base_unit is often the
        // roll itself ("roll"), which made "-1194 roll" read as rolls.
        unit: cutMode.get(itemId) ? "m" : (it.base_unit || "pcs"),
        ...(cutMode.get(itemId) ? { rolls: { whole: storeQty, open: openRem } } : {}),
        ...(opts.includeWarehouse ? { split: { store: storeBase, warehouse: whBase } } : {}),
      });
    }
  }
  return shortages;
};

const rollsText = (n: number) => `${n} roll${Math.abs(n) === 1 ? "" : "s"}`;

/** Format shortages as a human-readable warning message. */
export const formatShortageMessage = (shortages: Shortage[]): string => {
  return shortages
    .map(
      (s) =>
        `• ${s.name}: store has ${s.available} ${s.unit}${s.rolls ? ` (${rollsText(s.rolls.whole)} + ${s.rolls.open} m open)` : ""}, need ${s.needed} ${s.unit} (short by ${s.shortBy} ${s.unit})`,
    )
    .join("\n");
};
