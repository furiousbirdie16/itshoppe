import { supabase } from "@/integrations/supabase/client";
import type { Item, ItemVariation, Supplier, Customer, PurchaseOrder, PurchaseOrderItem, Quotation, QuotationItem, Invoice, InvoiceItem, InventoryMovement, OverseasSupplier, OverseasPurchaseOrder, OverseasPurchaseOrderItem, ShipmentTracking, OnlineSale, Loan, CashAccount, CashTransaction, Payable, LoanPayment, OverseasPoPayment , SoldUnit, SerialEvent } from "@/types/database";
import { logActivity } from "@/lib/activity-log";
import { shortfallFor, lineForUnits, serialTrackingApplies, SERIAL_TRACKING_SINCE, type Shortfall, type ShortfallLine } from "@/lib/serial-shortfall";
import { applyVariationDelta } from "@/lib/variations";
import { recordMovement } from "@/lib/inventoryLog";
import { payablePosting } from "@/lib/payable-posting";
import { isForeign, fxPosition } from "@/lib/fx";
import { fetchAllRows } from "@/lib/paginate";
import { pickLastOverseasCosts, type LastCost } from "@/lib/last-overseas-cost";
import { costFromRows } from "@/lib/branch-cost";


// eslint-disable-next-line @typescript-eslint/no-explicit-any
const _sb: any = supabase as any;
const _from = (table: string) => _sb.from(table);

/** Read the branch-scoped stock row (returns zeros if missing). */
export async function getBranchStock(itemId: string, branchId: string) {
  const { data } = await _from("item_branch_stock")
    .select("warehouse_quantity, store_quantity, quantity, open_roll_remaining, units_per_stock, cost_price")
    .eq("item_id", itemId)
    .eq("branch_id", branchId)
    .maybeSingle();
  const r = (data as any) || {};
  return {
    warehouse_quantity: Number(r.warehouse_quantity || 0),
    store_quantity: Number(r.store_quantity || 0),
    quantity: Number(r.quantity || 0),
    open_roll_remaining: Number(r.open_roll_remaining || 0),
    units_per_stock: Number(r.units_per_stock || 1),
    /** This branch's own cost; null when it has none yet (the company cost applies). */
    cost_price: r.cost_price == null ? null : Number(r.cost_price),
  };
}

/** RPC wrapper — mutates item_branch_stock atomically. */
async function applyBranchStockRpc(args: {
  itemId: string;
  branchId: string;
  location: "warehouse" | "store";
  deltaStock: number;
  deltaOpen?: number;
  unitsPerStock?: number | null;
}) {
  const { data, error } = await _sb.rpc("apply_branch_stock_change", {
    _item_id: args.itemId,
    _branch_id: args.branchId,
    _location: args.location,
    _delta_stock: args.deltaStock,
    _delta_open: args.deltaOpen ?? 0,
    _units_per_stock: args.unitsPerStock ?? null,
  });
  if (error) throw error;
  return (Array.isArray(data) ? data[0] : data) as {
    warehouse_quantity: number;
    store_quantity: number;
    quantity: number;
    open_roll_remaining: number;
    units_per_stock: number;
    wh_before: number;
    st_before: number;
    open_before: number;
  };
}

// ---------- Item Variations ----------
export const getItemVariations = async (itemId?: string): Promise<ItemVariation[]> => {
  return fetchAllRows<ItemVariation>(() => {
    let q = from("item_variations").select("*, items(*)").order("name").order("id");
    if (itemId) q = q.eq("item_id", itemId);
    return q;
  });
};

export const createItemVariation = async (v: Partial<ItemVariation>) => {
  const { data, error } = await from("item_variations").insert(v).select().single();
  if (error) throw error;
  return data as ItemVariation;
};

export const updateItemVariation = async (id: string, v: Partial<ItemVariation>) => {
  const { data, error } = await from("item_variations").update(v).eq("id", id).select().single();
  if (error) throw error;
  return data as ItemVariation;
};

export const deleteItemVariation = async (id: string) => {
  const { error } = await from("item_variations").delete().eq("id", id);
  if (error) throw error;
};

/**
 * Apply a sale (qty>0) or restore (qty<0) against `item_branch_stock` for the
 * TRANSACTION'S branch (never the currently-viewed branch). Variation-aware.
 * All sales deduct from the branch's store bucket; restores add back to store.
 */
export const applyStockChange = async (params: {
  itemId: string;
  variationId: string | null;
  branchId: string;
  qty: number; // positive = deduct, negative = restore
  referenceId: string;
  referenceType: string;
  movementType: "in_po" | "out_invoice" | "out_online_sale";
  notes?: string;
  /**
   * The item and variation rows, when the caller already fetched them for a
   * whole invoice at once. Saves two round trips per line.
   */
  preloaded?: {
    item?: { base_unit: string | null; units_per_stock: number | null } | null;
    variation?: { type: string; factor: number } | null;
  };
}) => {
  const { itemId, variationId, branchId, qty, referenceId, referenceType, movementType, notes, preloaded } = params;
  if (qty === 0) return;
  if (!branchId) throw new Error("applyStockChange: branchId is required");

  // Independent reads, so they go together rather than one after another.
  const [item, cur, v] = await Promise.all([
    preloaded && "item" in preloaded
      ? Promise.resolve(preloaded.item)
      : _from("items").select("base_unit, units_per_stock").eq("id", itemId).maybeSingle().then((r: any) => r.data),
    // Current branch stock (before mutation) for ledger + variation math.
    getBranchStock(itemId, branchId),
    !variationId
      ? Promise.resolve(null)
      : preloaded && "variation" in preloaded
        ? Promise.resolve(preloaded.variation)
        : _from("item_variations").select("type, factor").eq("id", variationId).single().then((r: any) => r.data),
  ]);
  const baseUnit = (item as any)?.base_unit ?? "pcs";
  const itemUps = Number((item as any)?.units_per_stock || 1);
  const effectiveUps = Math.max(cur.units_per_stock || 0, itemUps || 0, 1);

  let baseUnitsMoved = qty;
  let deltaStock = -qty; // default: deduct N stock units from store
  let deltaOpen = 0;

  if (variationId) {
    const variation = v as any;
    if (!variation) return;
    baseUnitsMoved = Number(variation.factor) * qty;

    if (variation.type === "cut") {
      // Simulate variation delta on the branch row
      const sim = applyVariationDelta(
        { quantity: cur.quantity, open_roll_remaining: cur.open_roll_remaining, units_per_stock: effectiveUps },
        { type: "cut", factor: Number(variation.factor) },
        qty,
      );
      const stockConsumed = cur.quantity - sim.quantity; // + = consumed, - = restored
      deltaStock = -stockConsumed;
      deltaOpen = sim.open_roll_remaining - cur.open_roll_remaining;
    } else {
      // "pack" variation: deducts baseUnitsMoved stock units directly
      deltaStock = -baseUnitsMoved;
    }
  }

  const result = await applyBranchStockRpc({
    itemId,
    branchId,
    location: "store",
    deltaStock,
    deltaOpen,
    unitsPerStock: variationId ? effectiveUps : null,
  });

  await recordMovement({
    itemId,
    variationId: variationId || null,
    branchId,
    type: movementType,
    quantity: Math.abs(baseUnitsMoved),
    unit: baseUnit || (variationId ? "m" : "pcs"),
    location: "store",
    referenceId,
    referenceType,
    notes: notes || (qty < 0 ? "Stock restored" : "Stock deducted"),
    balanceBefore: cur.store_quantity,
    balanceAfter: result.store_quantity,
    openBefore: cur.open_roll_remaining,
    openAfter: result.open_roll_remaining,
  });
};

/**
 * Set absolute warehouse/store quantities for an item in a SPECIFIC branch.
 * `item_branch_stock` is the single source of truth for stock, so manual edits
 * (item form, bulk edit upload) must go through here — writing the legacy
 * `items.warehouse_quantity` / `items.store_quantity` columns has no effect.
 */
export const setBranchQuantities = async (params: {
  itemId: string;
  branchId: string;
  warehouse?: number | null;
  store?: number | null;
  notes?: string;
}) => {
  const { itemId, branchId, warehouse, store, notes } = params;
  if (!branchId) throw new Error("A branch must be selected to edit quantities");

  const cur = await getBranchStock(itemId, branchId);
  const targets: { location: "warehouse" | "store"; target: number; before: number }[] = [];
  if (warehouse !== null && warehouse !== undefined && Number(warehouse) !== cur.warehouse_quantity) {
    targets.push({ location: "warehouse", target: Number(warehouse), before: cur.warehouse_quantity });
  }
  if (store !== null && store !== undefined && Number(store) !== cur.store_quantity) {
    targets.push({ location: "store", target: Number(store), before: cur.store_quantity });
  }
  // An empty list, not undefined: callers hand this straight to
  // notifyInventoryAdjustments, and editing an item without touching its
  // quantities is the ordinary case, not a signal that nothing came back.
  if (targets.length === 0) return [];

  const { data: item } = await _from("items").select("base_unit").eq("id", itemId).maybeSingle();
  const baseUnit = (item as any)?.base_unit ?? "pcs";

  const movementIds: string[] = [];
  for (const t of targets) {
    const delta = t.target - t.before;
    const result = await applyBranchStockRpc({
      itemId,
      branchId,
      location: t.location,
      deltaStock: delta,
    });
    const id = await recordMovement({
      itemId,
      branchId,
      type: delta > 0 ? "adjust_surplus" : "adjust_missing",
      quantity: Math.abs(delta),
      unit: baseUnit,
      location: t.location,
      referenceType: "manual_adjustment",
      notes: notes || "Manual quantity edit",
      balanceBefore: t.before,
      balanceAfter: t.location === "warehouse" ? result.warehouse_quantity : result.store_quantity,
    });
    if (id) movementIds.push(id);
  }

  // Returned rather than announced here: a bulk edit calls this once per item,
  // and one message per item would be unreadable. The caller batches.
  return movementIds;
};

/**
 * Set the metres left on the open roll, for one branch.
 *
 * `items.open_roll_remaining` is a legacy column that nothing reads: the live
 * figure lives on `item_branch_stock`, exactly as the warehouse and store
 * counts do. Writing the item row looked like it worked and changed nothing,
 * which is why a corrected remainder kept springing back.
 *
 * Recorded as an adjustment like any other, so a roll that turns out to hold
 * more or less than the system thought leaves a trail.
 */
export const setBranchOpenRoll = async (params: {
  itemId: string;
  branchId: string;
  openRoll: number;
  notes?: string;
}): Promise<string[]> => {
  const { itemId, branchId, openRoll, notes } = params;
  if (!branchId) throw new Error("A branch must be selected to edit the open roll");

  const cur = await getBranchStock(itemId, branchId);
  const target = Number(openRoll) || 0;
  const delta = target - Number(cur.open_roll_remaining || 0);
  if (delta === 0) return [];

  const { data: item } = await _from("items").select("base_unit").eq("id", itemId).maybeSingle();
  const baseUnit = (item as any)?.base_unit ?? "m";

  // The open roll belongs to the store: it is the one someone has cut into.
  const result = await applyBranchStockRpc({
    itemId,
    branchId,
    location: "store",
    deltaStock: 0,
    deltaOpen: delta,
  });

  const id = await recordMovement({
    itemId,
    branchId,
    type: delta > 0 ? "adjust_surplus" : "adjust_missing",
    quantity: Math.abs(delta),
    unit: baseUnit,
    location: "store",
    referenceType: "open_roll_adjustment",
    notes: notes || `Open roll: ${cur.open_roll_remaining} → ${target}`,
    balanceBefore: cur.store_quantity,
    balanceAfter: result.store_quantity,
    openBefore: cur.open_roll_remaining,
    openAfter: result.open_roll_remaining,
  });

  return id ? [id] : [];
};

/**
 * Announce stock adjustments over Telegram.
 *
 * Adjustments are the movements with no document behind them — someone saying
 * the shelf holds a different number than the system does — so they are the
 * ones worth seeing as they happen. Batched, because a bulk edit makes many.
 */
export const notifyInventoryAdjustments = (movementIds: string[] | undefined | null) => {
  const ids = (movementIds || []).filter(Boolean);
  if (ids.length === 0) return;
  notify("notify-inventory", { movement_ids: ids });
};


// eslint-disable-next-line @typescript-eslint/no-explicit-any
const db = (supabase as any);
const from = (table: string) => db.from(table);

/**
 * A sale counts once the customer has paid. Shared so the dashboard, the trend
 * chart and the customer list cannot drift into three different answers.
 */
export const SOLD_INVOICE_STATUSES: Invoice["status"][] = ["paid", "completed"];

/**
 * Every status that means the customer actually placed an order — anything but
 * a draft or a cancellation.
 *
 * Used for "when did they last order", which is a question about contact, not
 * about money: an order that is confirmed, reserved or shipped is still an
 * order. `completed` was missing, so a customer whose invoices had all been
 * fulfilled looked dormant.
 */
export const ORDERED_INVOICE_STATUSES: Invoice["status"][] = [
  "confirmed", "unpaid", "reserved", "shipped", "paid", "completed",
];

// Items
export const getItems = async (): Promise<Item[]> => {
  return fetchAllRows<Item>(() =>
    from("items").select("*").neq("status", "archived").order("name").order("id"),
  );
};

/**
 * Items with their real on-hand quantity.
 *
 * `items.quantity` is a legacy column that stock movements stopped maintaining
 * when per-branch stock was introduced — item_branch_stock is the source of
 * truth. Anything showing stock to a user must go through here, or it will show
 * a figure frozen at the migration date.
 *
 * Pass a branchId to scope to one branch; omit it to total every branch.
 */
export const getItemsWithStock = async (branchId?: string | null): Promise<Item[]> => {
  const items = await getItems();
  // One row per item per branch, so this passes 1000 sooner than any other read
  // here — and a short read would understate stock on hand, not just a total.
  const stock = await fetchAllRows<any>(() => {
    let stockQ = from("item_branch_stock")
      .select("item_id, quantity, warehouse_quantity, store_quantity, open_roll_remaining, cost_price")
      .order("id");
    if (branchId) stockQ = stockQ.eq("branch_id", branchId);
    return stockQ;
  });
  const costRows: Record<string, { quantity: number; cost_price: number | null }[]> = {};
  for (const r of (stock as any[]) || []) (costRows[r.item_id] ||= []).push(r);

  const byItem: Record<string, { quantity: number; warehouse: number; store: number; open: number }> = {};
  for (const r of (stock as any[]) || []) {
    const e = (byItem[r.item_id] ||= { quantity: 0, warehouse: 0, store: 0, open: 0 });
    e.quantity += Number(r.quantity || 0);
    e.warehouse += Number(r.warehouse_quantity || 0);
    e.store += Number(r.store_quantity || 0);
    e.open += Number(r.open_roll_remaining || 0);
  }

  return items.map((i: any) => {
    const s = byItem[i.id];
    return {
      ...i,
      quantity: s?.quantity ?? 0,
      warehouse_quantity: s?.warehouse ?? 0,
      store_quantity: s?.store ?? 0,
      open_roll_remaining: s?.open ?? 0,
      // The branch's own cost, or every branch blended by stock (lib/branch-cost).
      cost_price: costFromRows(Number(i.cost_price || 0), costRows[i.id] || []),
    };
  });
};

export const getArchivedItems = async (): Promise<Item[]> => {
  return fetchAllRows<Item>(() =>
    from("items").select("*").eq("status", "archived").order("name").order("id"),
  );
};

export const getAllItems = async (): Promise<Item[]> => {
  return fetchAllRows<Item>(() => from("items").select("*").order("name").order("id"));
};

export const archiveItems = async (ids: string[], email?: string | null) => {
  const { error } = await from("items").update({
    status: "archived",
    archived_at: new Date().toISOString(),
    archived_by_email: email || null,
    updated_at: new Date().toISOString(),
  }).in("id", ids);
  if (error) throw error;
  for (const id of ids) await logActivity("archived_item", "inventory", id);
};

export const unarchiveItems = async (ids: string[]) => {
  const { error } = await from("items").update({
    status: "active",
    archived_at: null,
    archived_by_email: null,
    updated_at: new Date().toISOString(),
  }).in("id", ids);
  if (error) throw error;
  for (const id of ids) await logActivity("unarchived_item", "inventory", id);
};

export const createItem = async (item: Partial<Item>) => {
  const { data, error } = await from("items").insert(item).select().single();
  if (error) throw error;
  const created = data as Item;
  await logActivity("created_item", "inventory", created.id, { name: created.name, sku: created.sku });
  return created;
};

export const updateItem = async (id: string, item: Partial<Item>) => {
  const { data: oldData } = await from("items").select("quantity").eq("id", id).single();
  const oldQty = (oldData as any)?.quantity;
  const { data, error } = await from("items").update({ ...item, updated_at: new Date().toISOString() }).eq("id", id).select().single();
  if (error) throw error;
  const updated = data as Item;
  const details: Record<string, unknown> = { name: updated.name, sku: updated.sku };
  if (item.quantity !== undefined && item.quantity !== oldQty) {
    details.quantity_from = oldQty;
    details.quantity_to = item.quantity;
  }
  await logActivity("updated_item", "inventory", id, details);
  return updated;
};

export const deleteItem = async (id: string) => {
  const { error } = await from("items").delete().eq("id", id);
  if (error) throw error;
  await logActivity("deleted_item", "inventory", id);
};

// Suppliers
export const getSuppliers = async (): Promise<Supplier[]> => {
  return fetchAllRows<Supplier>(() => from("suppliers").select("*").order("name").order("id"));
};

export const createSupplier = async (s: Partial<Supplier>) => {
  const { data, error } = await from("suppliers").insert(s).select().single();
  if (error) throw error;
  return data as Supplier;
};

export const updateSupplier = async (id: string, s: Partial<Supplier>) => {
  const { data, error } = await from("suppliers").update(s).eq("id", id).select().single();
  if (error) throw error;
  return data as Supplier;
};

export const deleteSupplier = async (id: string) => {
  const { error } = await from("suppliers").delete().eq("id", id);
  if (error) throw error;
};

// Loans
export const getLoans = async (): Promise<Loan[]> => {
  return fetchAllRows<Loan>(() =>
    from("loans").select("*").order("due_date", { ascending: true, nullsFirst: false }).order("id"),
  );
};

export const createLoan = async (l: Partial<Loan>) => {
  const { data, error } = await from("loans").insert(l).select().single();
  if (error) throw error;
  const created = data as Loan;
  await logActivity("created_loan", "loan", created.id, { lender: created.lender, principal_amount: created.principal_amount });
  return created;
};

export const updateLoan = async (id: string, l: Partial<Loan>) => {
  const { data, error } = await from("loans").update({ ...l, updated_at: new Date().toISOString() }).eq("id", id).select().single();
  if (error) throw error;
  const updated = data as Loan;
  await logActivity("updated_loan", "loan", id, { lender: updated.lender });
  return updated;
};

export const deleteLoan = async (id: string) => {
  const { error } = await from("loans").delete().eq("id", id);
  if (error) throw error;
  await logActivity("deleted_loan", "loan", id);
};

// ---- Loan interest payments -------------------------------------------------

export const getLoanPayments = async (): Promise<LoanPayment[]> =>
  fetchAllRows<LoanPayment>(() =>
    from("loan_payments")
      .select("*")
      .order("payment_date", { ascending: false })
      .order("id", { ascending: false }),
  );

/**
 * Takes the interest out of the account it was paid from.
 *
 * A normal withdrawal, so it shows in the ledger and the running balance like
 * any other. The unique index on loan_payment_id is what makes this safe to
 * repeat: a second posting for the same payment fails rather than deducting the
 * interest twice.
 */
const postLoanPayment = async (payment: LoanPayment) => {
  const { data: existing } = await from("cash_transactions")
    .select("id, amount, account_id, txn_date").eq("loan_payment_id", payment.id).maybeSingle();

  const accountId = payment.cash_account_id;
  const amount = Number(payment.amount || 0);

  // Recorded without an account, or for nothing: no money moved, so no entry.
  if (!accountId || amount <= 0) {
    if (existing) await deleteCashTransaction((existing as any).id);
    return;
  }

  // The lender is the payee, read from the loan so the ledger row says who was
  // paid rather than carrying a loan id nobody can read.
  const { data: loan } = await from("loans").select("lender").eq("id", payment.loan_id).maybeSingle();

  const entry = {
    account_id: accountId,
    txn_date: payment.payment_date,
    direction: "out",
    amount,
    category: "Loan Interest",
    payee: (loan as any)?.lender || "",
    reference: "",
    notes: payment.notes || "Interest payment",
  };

  if (existing) {
    const { error } = await from("cash_transactions")
      .update({ ...entry, updated_at: new Date().toISOString() })
      .eq("id", (existing as any).id);
    if (error) throw error;
    return;
  }

  const actor = await currentActor();
  const { error } = await from("cash_transactions").insert({
    ...entry,
    loan_payment_id: payment.id,
    created_by: actor.id,
    created_by_email: actor.email,
  });
  if (error) throw error;
};

export const createLoanPayment = async (p: Partial<LoanPayment>) => {
  const { data, error } = await from("loan_payments").insert({
    loan_id: p.loan_id,
    payment_date: p.payment_date,
    amount: p.amount,
    cash_account_id: p.cash_account_id || null,
    notes: p.notes || "",
  }).select().single();
  if (error) throw error;
  const created = data as LoanPayment;
  await logActivity("created_loan_payment", "loan", created.loan_id, { amount: created.amount });
  await postLoanPayment(created);
  return created;
};

export const deleteLoanPayment = async (id: string) => {
  // Remove the withdrawal first: once the payment is gone its posting is
  // unattributable, and ON DELETE SET NULL would strand it in the ledger.
  const { data: posted } = await from("cash_transactions")
    .select("id").eq("loan_payment_id", id).maybeSingle();
  if (posted) await deleteCashTransaction((posted as any).id);

  const { error } = await from("loan_payments").delete().eq("id", id);
  if (error) throw error;
  await logActivity("deleted_loan_payment", "loan", id);
};

// Overseas Suppliers
export const getOverseasSuppliers = async (): Promise<OverseasSupplier[]> => {
  return fetchAllRows<OverseasSupplier>(() =>
    from("overseas_suppliers").select("*").order("name").order("id"),
  );
};

export const createOverseasSupplier = async (s: Partial<OverseasSupplier>) => {
  const { data, error } = await from("overseas_suppliers").insert(s).select().single();
  if (error) throw error;
  return data as OverseasSupplier;
};

export const updateOverseasSupplier = async (id: string, s: Partial<OverseasSupplier>) => {
  const { data, error } = await from("overseas_suppliers").update({ ...s, updated_at: new Date().toISOString() }).eq("id", id).select().single();
  if (error) throw error;
  return data as OverseasSupplier;
};

export const deleteOverseasSupplier = async (id: string) => {
  const { error } = await from("overseas_suppliers").delete().eq("id", id);
  if (error) throw error;
};

// Customers
export const getCustomers = async (): Promise<Customer[]> => {
  return fetchAllRows<Customer>(() => from("customers").select("*").order("name").order("id"));
};

export const createCustomer = async (c: Partial<Customer>) => {
  const { data, error } = await from("customers").insert(c).select().single();
  if (error) throw error;
  return data as Customer;
};

export const updateCustomer = async (id: string, c: Partial<Customer>) => {
  const { data, error } = await from("customers").update(c).eq("id", id).select().single();
  if (error) throw error;
  return data as Customer;
};

export const deleteCustomer = async (id: string) => {
  const { error } = await from("customers").delete().eq("id", id);
  if (error) throw error;
};

// Purchase Orders
export const getPurchaseOrders = async (): Promise<PurchaseOrder[]> => {
  return fetchAllRows<PurchaseOrder>(() =>
    from("purchase_orders").select("*, suppliers(*)").order("created_at", { ascending: false }).order("id"),
  );
};

export const createPurchaseOrder = async (po: Partial<PurchaseOrder>) => {
  const { data, error } = await from("purchase_orders").insert(po).select().single();
  if (error) throw error;
  const created = data as PurchaseOrder;
  await logActivity("created_purchase_order", "purchase_order", created.id, { po_number: created.po_number });
  return created;
};

export const updatePurchaseOrder = async (id: string, po: Partial<PurchaseOrder>) => {
  // If the user is moving the PO into "received" status directly (e.g. via the edit form),
  // auto-receive any outstanding quantities so inventory stock is added. Idempotent —
  // already-received quantities are skipped.
  const wantsReceived = (po as any)?.status === "received";
  if (wantsReceived) {
    const { data: lines } = await from("purchase_order_items").select("id, item_id, quantity, received_quantity").eq("po_id", id);
    const toReceive = ((lines as any[]) || [])
      .map((li: any) => ({
        poItemId: li.id,
        itemId: li.item_id ?? null,
        quantity: Math.max(0, Number(li.quantity || 0) - Number(li.received_quantity || 0)),
        location: "warehouse" as const,
      }))
      .filter((li) => li.quantity > 0);
    if (toReceive.length > 0) {
      await receivePO(id, toReceive);
    }
  }

  const { data, error } = await from("purchase_orders").update({ ...po, updated_at: new Date().toISOString() }).eq("id", id).select().single();
  if (error) throw error;
  return data as PurchaseOrder;
};

export const deletePurchaseOrder = async (id: string) => {
  const { error } = await from("purchase_orders").delete().eq("id", id);
  if (error) throw error;
};

export const getPOItems = async (poId: string): Promise<PurchaseOrderItem[]> => {
  const { data, error } = await from("purchase_order_items").select("*, items(*)").eq("po_id", poId);
  if (error) throw error;
  return data;
};

export const createPOItems = async (items: Partial<PurchaseOrderItem>[]) => {
  const { error } = await from("purchase_order_items").insert(items);
  if (error) throw error;
};

export const deletePOItems = async (poId: string) => {
  const { error } = await from("purchase_order_items").delete().eq("po_id", poId);
  if (error) throw error;
};

// Receive PO
export const receivePO = async (
  poId: string,
  itemsToReceive: { poItemId: string; itemId: string | null; quantity: number; location?: "warehouse" | "store" }[],
  receivedDate?: string,
  branchOverride?: string | null,
) => {
  const rcvDate = receivedDate || new Date().toISOString().split("T")[0];
  const { data: poRow } = await from("purchase_orders").select("branch_id, status").eq("id", poId).single();
  const originalBranchId: string | null = (poRow as any)?.branch_id ?? null;
  const poBranchId: string | null = branchOverride ?? originalBranchId;
  if (!poBranchId) throw new Error("This PO has no branch assigned. Edit the PO and set its branch before receiving.");

  if (branchOverride && branchOverride !== originalBranchId) {
    await from("purchase_orders").update({ branch_id: branchOverride, updated_at: new Date().toISOString() }).eq("id", poId);
    await logActivity("changed_po_branch", "purchase_order", poId, { from: originalBranchId, to: branchOverride });
  }

  for (const item of itemsToReceive) {
    const { data: poItem } = await from("purchase_order_items").select("received_quantity").eq("id", item.poItemId).single();
    const newReceived = ((poItem as any)?.received_quantity || 0) + item.quantity;
    await from("purchase_order_items").update({ received_quantity: newReceived, received_date: rcvDate }).eq("id", item.poItemId);

    if (!item.itemId) continue;

    const location: "warehouse" | "store" = item.location || "warehouse";
    const result = await applyBranchStockRpc({
      itemId: item.itemId,
      branchId: poBranchId,
      location,
      deltaStock: item.quantity,
    });
    const before = location === "store" ? result.st_before : result.wh_before;
    const after = location === "store" ? result.store_quantity : result.warehouse_quantity;

    await recordMovement({
      itemId: item.itemId,
      branchId: poBranchId,
      type: "in_po",
      quantity: item.quantity,
      unit: "pcs",
      location,
      referenceId: poId,
      referenceType: "purchase_order",
      notes: `Received from PO on ${rcvDate} → ${location}`,
      balanceBefore: before,
      balanceAfter: after,
    });
  }


  const { data: allItems } = await from("purchase_order_items").select("quantity, received_quantity").eq("po_id", poId);
  const allReceived = (allItems as any[])?.every((i: any) => i.received_quantity >= i.quantity);
  const someReceived = (allItems as any[])?.some((i: any) => i.received_quantity > 0);
  const cur = (poRow as any)?.status;
  let newStatus: string;
  if (cur === "closed") {
    newStatus = cur;
  } else if (allReceived) {
    newStatus = "received";
  } else if (someReceived) {
    newStatus = "partially_received";
  } else {
    newStatus = "draft";
  }
  await from("purchase_orders").update({ status: newStatus, updated_at: new Date().toISOString() }).eq("id", poId);
  await logActivity("received_purchase_order", "purchase_order", poId, { status: newStatus });
};

// Undo Receive — reverses received quantities for selected PO line items and deducts inventory
export const unreceivePO = async (
  poId: string,
  itemsToUnreceive: { poItemId: string; itemId: string | null; quantity: number }[],
) => {
  const { data: poRow } = await from("purchase_orders").select("branch_id").eq("id", poId).single();
  const poBranchId: string | null = (poRow as any)?.branch_id ?? null;

  for (const item of itemsToUnreceive) {
    if (item.quantity <= 0) continue;
    const { data: poItem } = await from("purchase_order_items").select("received_quantity").eq("id", item.poItemId).single();
    const currentReceived = (poItem as any)?.received_quantity || 0;
    const undoQty = Math.min(item.quantity, currentReceived);
    if (undoQty <= 0) continue;
    const newReceived = currentReceived - undoQty;
    await from("purchase_order_items")
      .update({ received_quantity: newReceived, received_date: newReceived === 0 ? null : undefined })
      .eq("id", item.poItemId);

    if (item.itemId && poBranchId) {
      const result = await applyBranchStockRpc({
        itemId: item.itemId,
        branchId: poBranchId,
        location: "warehouse",
        deltaStock: -undoQty,
      });
      await recordMovement({
        itemId: item.itemId,
        branchId: poBranchId,
        type: "in_po",
        quantity: undoQty,
        unit: "pcs",
        location: "warehouse",
        referenceId: poId,
        referenceType: "purchase_order_undo",
        notes: `Undo receive from PO`,
        balanceBefore: result.wh_before,
        balanceAfter: result.warehouse_quantity,
      });
    }

  }

  const { data: allItems } = await from("purchase_order_items").select("quantity, received_quantity").eq("po_id", poId);
  const allReceived = (allItems as any[])?.every((i: any) => i.received_quantity >= i.quantity);
  const someReceived = (allItems as any[])?.some((i: any) => i.received_quantity > 0);
  const newStatus = allReceived ? "received" : someReceived ? "partially_received" : "draft";
  await from("purchase_orders").update({ status: newStatus, updated_at: new Date().toISOString() }).eq("id", poId);
  await logActivity("undo_receive_purchase_order", "purchase_order", poId, { status: newStatus });
};

// Quotations
export const getQuotations = async (branchId?: string | null): Promise<Quotation[]> => {
  return fetchAllRows<Quotation>(() => {
    let q = from("quotations").select("*, customers(*)")
      .order("created_at", { ascending: false }).order("id");
    if (branchId) q = q.eq("branch_id", branchId);
    return q;
  });
};

export const createQuotation = async (q: Partial<Quotation>) => {
  const { data, error } = await from("quotations").insert(q).select().single();
  if (error) throw error;
  const created = data as Quotation;
  await logActivity("created_quotation", "quotation", created.id, { quotation_number: created.quotation_number });
  return created;
};

export const updateQuotation = async (id: string, q: Partial<Quotation>) => {
  const { data, error } = await from("quotations").update(q).eq("id", id).select().single();
  if (error) throw error;
  return data as Quotation;
};

export const revertQuotation = async (id: string) => {
  const { error } = await from("quotations").update({ status: "draft" }).eq("id", id);
  if (error) throw error;
  await logActivity("reverted_quotation", "quotation", id);
};

export const deleteQuotation = async (id: string) => {
  const { error } = await from("quotations").delete().eq("id", id);
  if (error) throw error;
};

export const getQuotationItems = async (qId: string): Promise<QuotationItem[]> => {
  const { data, error } = await from("quotation_items").select("*, items(*), item_variations(*)").eq("quotation_id", qId);
  if (error) throw error;
  return data;
};

export const createQuotationItems = async (items: Partial<QuotationItem>[]) => {
  const { error } = await from("quotation_items").insert(items);
  if (error) throw error;
};

export const deleteQuotationItems = async (qId: string) => {
  const { error } = await from("quotation_items").delete().eq("quotation_id", qId);
  if (error) throw error;
};

// Convert Quotation to Invoice
export const convertQuotationToInvoice = async (quotationId: string) => {
  const { data: quotation } = await from("quotations").select("*").eq("id", quotationId).single();
  if (!quotation) throw new Error("Quotation not found");

  const { data: qItems } = await from("quotation_items").select("*").eq("quotation_id", quotationId);
  const q = quotation as any;
  const invNumber = await generateInvoiceNumber();
  const invoiceDate = new Date().toISOString().split("T")[0];

  // Carry over payment terms / due date from the quotation.
  // Priority: explicit payment_due_date > computed from payment_terms (relative to invoice date).
  let dueDate: string | null = q.payment_due_date || null;
  if (!dueDate && q.payment_terms != null) {
    const d = new Date(invoiceDate);
    d.setDate(d.getDate() + Number(q.payment_terms));
    dueDate = d.toISOString().split("T")[0];
  }

  const { data: invoice, error } = await from("invoices").insert({
    invoice_number: invNumber,
    customer_id: q.customer_id,
    quotation_id: quotationId,
    status: "draft",
    invoice_date: invoiceDate,
    due_date: dueDate,
    notes: q.notes,
    total_amount: q.total_amount,
    sales_agent: q.sales_agent || "",
    branch_id: q.branch_id,
  }).select().single();

  if (error) throw error;

  if (qItems && (qItems as any[]).length > 0) {
    await from("invoice_items").insert(
      (qItems as any[]).map((qi: any) => ({
        invoice_id: (invoice as any).id,
        item_id: qi.item_id,
        item_name: qi.item_name,
        quantity: qi.quantity,
        unit_price: qi.unit_price,
        variation_id: qi.variation_id,
        // A discounted line keeps its price before discount and the discount.
        ...(qi.discount ? { list_price: qi.list_price, discount: qi.discount } : {}),
      }))
    );
  }

  await from("quotations").update({ status: "accepted" }).eq("id", quotationId);
  await logActivity("converted_quotation_to_invoice", "invoice", (invoice as any).id, { from_quotation: quotationId });
  return invoice as Invoice;
};

// Invoices
export const getInvoices = async (branchId?: string | null): Promise<Invoice[]> =>
  fetchAllRows<Invoice>(() => {
    let q = from("invoices")
      .select("*, customers(*)")
      .order("created_at", { ascending: false })
      .order("id", { ascending: false });
    if (branchId) q = q.eq("branch_id", branchId);
    return q;
  });

export const createInvoice = async (inv: Partial<Invoice>) => {
  // The customer comes back joined, as getInvoices returns it. The PDF preview
  // opens on this row the moment the invoice is created, and without the join
  // it printed "Bill To —" for an invoice that had a customer all along.
  const { data, error } = await from("invoices").insert(inv).select("*, customers(*)").single();
  if (error) throw error;
  const created = data as Invoice;
  await logActivity("created_invoice", "invoice", created.id, { invoice_number: created.invoice_number });
  return created;
};

export const updateInvoice = async (id: string, inv: Partial<Invoice>) => {
  const { data, error } = await from("invoices").update({ ...inv, updated_at: new Date().toISOString() }).eq("id", id).select().single();
  if (error) throw error;
  return data as Invoice;
};

export const deleteInvoice = async (id: string) => {
  // If this invoice currently has stock deducted, restore inventory before deleting.
  const { data: invRow } = await from("invoices").select("inventory_deducted, branch_id").eq("id", id).maybeSingle();
  const stockCurrentlyDeducted = !!(invRow as any)?.inventory_deducted;
  const branchId: string | null = (invRow as any)?.branch_id ?? null;

  if (stockCurrentlyDeducted && branchId) {
    const { data: invItems } = await from("invoice_items").select("*").eq("invoice_id", id);
    for (const invItem of (invItems as any[]) || []) {
      if (!invItem.item_id) continue;
      await applyStockChange({
        itemId: invItem.item_id,
        variationId: invItem.variation_id || null,
        branchId,
        qty: -invItem.quantity, // restore
        referenceId: id,
        referenceType: "invoice_delete",
        movementType: "in_po",
        notes: "Restored — invoice deleted",
      });
    }
  }

  const { error } = await from("invoices").delete().eq("id", id);
  if (error) throw error;
};

/**
 * The saved copy of a document, read fresh for its PDF. The row a list hands
 * over can be from before an edit: the list refetches in the background, so a
 * PDF opened right after saving printed the old total and the old customer
 * (INV-01719 showed 63,400 and JABS after being edited to 63,850). Falls back
 * to the row given if the read fails, so the preview still opens.
 */
export const freshDocumentRow = async <T extends { id: string }>(
  table: "invoices" | "quotations" | "purchase_orders" | "overseas_purchase_orders",
  row: T,
): Promise<T> => {
  const join = {
    invoices: "customers(*)",
    quotations: "customers(*)",
    purchase_orders: "suppliers(*)",
    overseas_purchase_orders: "overseas_suppliers(*)",
  }[table];
  const { data, error } = await from(table).select(`*, ${join}`).eq("id", row.id).maybeSingle();
  if (error || !data) return row;
  return { ...row, ...(data as any) };
};

export const getInvoiceItems = async (invId: string): Promise<InvoiceItem[]> => {
  const { data, error } = await from("invoice_items").select("*, items(*), item_variations(*)").eq("invoice_id", invId);
  if (error) throw error;
  return data;
};

export const createInvoiceItems = async (items: Partial<InvoiceItem>[]) => {
  const { error } = await from("invoice_items").insert(items);
  if (error) throw error;
};

export const deleteInvoiceItems = async (invId: string) => {
  const { error } = await from("invoice_items").delete().eq("invoice_id", invId);
  if (error) throw error;
};

// Internal: deduct stock for an invoice exactly once.
//
// The flag is claimed BEFORE the stock moves, in one conditional update. This
// used to read the flag, deduct, then set it — so marking an invoice paid and,
// while that was still saving, marking it shipped had both read "not yet
// deducted" and both deducted: the stock went out twice. Postgres lets only one
// `update … where inventory_deducted = false` match the row; the other finds
// nothing to claim and leaves the stock alone.
const deductInvoiceStockIfNeeded = async (invoiceId: string, notes: string) => {
  const { data: invRow } = await from("invoices").select("inventory_deducted, branch_id").eq("id", invoiceId).maybeSingle();
  if ((invRow as any)?.inventory_deducted) return false;
  const branchId: string | null = (invRow as any)?.branch_id ?? null;
  if (!branchId) throw new Error("This invoice has no branch assigned. Set the invoice branch before deducting stock.");

  const { data: claimed, error: claimErr } = await from("invoices")
    .update({ inventory_deducted: true, updated_at: new Date().toISOString() })
    .eq("id", invoiceId)
    .eq("inventory_deducted", false)
    .select("id");
  if (claimErr) throw claimErr;
  if (!claimed || claimed.length === 0) return false; // the other action got there first

  let applied = 0;
  try {
    const { data: invItems, error: itemsErr } = await from("invoice_items").select("*").eq("invoice_id", invoiceId);
    if (itemsErr) throw itemsErr;
    const lines = ((invItems || []) as any[]).filter((l) => l.item_id);

    // Every item and variation row in two queries, instead of two per line.
    const itemIds = [...new Set(lines.map((l) => l.item_id as string))];
    const variationIds = [...new Set(lines.map((l) => l.variation_id).filter(Boolean) as string[])];
    const [itemRows, variationRows] = await Promise.all([
      itemIds.length
        ? _from("items").select("id, base_unit, units_per_stock").in("id", itemIds).then((r: any) => (r.data || []) as any[])
        : Promise.resolve([] as any[]),
      variationIds.length
        ? _from("item_variations").select("id, type, factor").in("id", variationIds).then((r: any) => (r.data || []) as any[])
        : Promise.resolve([] as any[]),
    ]);
    const itemById = new Map<string, any>(itemRows.map((r) => [r.id, r]));
    const variationById = new Map<string, any>(variationRows.map((r) => [r.id, r]));

    // Different items run side by side; lines of the SAME item stay in order,
    // because each reads the balance the one before it left behind.
    const byItem = new Map<string, any[]>();
    for (const l of lines) byItem.set(l.item_id, [...(byItem.get(l.item_id) || []), l]);

    const results = await Promise.allSettled(
      [...byItem.values()].map(async (group) => {
        for (const invItem of group) {
          await applyStockChange({
            itemId: invItem.item_id,
            variationId: invItem.variation_id || null,
            branchId,
            qty: invItem.quantity,
            referenceId: invoiceId,
            referenceType: "invoice",
            movementType: "out_invoice",
            notes,
            preloaded: {
              item: itemById.get(invItem.item_id) ?? null,
              variation: invItem.variation_id ? variationById.get(invItem.variation_id) ?? null : null,
            },
          });
          applied++;
        }
      }),
    );
    const failed = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
    if (failed) throw failed.reason;
  } catch (e) {
    // Nothing moved yet: hand the claim back so a retry can deduct. Once some
    // lines have moved, keep it — releasing it would let a retry take those
    // lines out a second time, which is the bug this guards against.
    if (applied === 0) {
      await from("invoices").update({ inventory_deducted: false }).eq("id", invoiceId);
    }
    throw e;
  }
  return true;
};

/**
 * Set an invoice's status from paid/shipped, atomically.
 *
 * Paid-then-shipped is "completed"; either alone is itself. Reading the status
 * and then writing it let a payment and a shipment saved at the same moment
 * overwrite each other, leaving an invoice that was both marked only one. Each
 * write here is conditional on the status it expects, so the second one to
 * land sees the first and completes the invoice.
 */
const settleInvoiceStatus = async (
  invoiceId: string,
  fields: Record<string, unknown>,
  other: "paid" | "shipped",
  alone: "paid" | "shipped",
): Promise<"completed" | "paid" | "shipped"> => {
  for (let attempt = 0; attempt < 3; attempt++) {
    const both = await from("invoices")
      .update({ ...fields, status: "completed" })
      .eq("id", invoiceId)
      .eq("status", other)
      .select("id");
    if (both.error) throw both.error;
    if (both.data?.length) return "completed";

    const one = await from("invoices")
      .update({ ...fields, status: alone })
      .eq("id", invoiceId)
      .neq("status", other)
      .select("id");
    if (one.error) throw one.error;
    if (one.data?.length) return alone;
  }
  throw new Error("This invoice was changed while saving. Refresh and check its status.");
};

// Confirm Invoice (mark shipped - legacy "shipped not paid") - deduct stock once
export const confirmInvoice = async (invoiceId: string) => {
  await deductInvoiceStockIfNeeded(invoiceId, "Deducted from invoice (shipped)");
  await from("invoices").update({ status: "confirmed", updated_at: new Date().toISOString() }).eq("id", invoiceId);
  await logActivity("confirmed_invoice", "invoice", invoiceId);
};

// Reserve invoice: allocate stock immediately, not yet paid, not yet shipped.
export const reserveInvoice = async (invoiceId: string) => {
  await deductInvoiceStockIfNeeded(invoiceId, "Deducted from invoice (reserved)");
  await from("invoices").update({ status: "reserved", updated_at: new Date().toISOString() }).eq("id", invoiceId);
  await logActivity("reserved_invoice", "invoice", invoiceId);
};

// Convert a Reserved order into an open sales order (legacy "confirmed" = shipped-not-paid bucket
// in this codebase represents an open, stock-deducted sale awaiting payment). Stock allocation
// is preserved.
export const convertReservedToSale = async (invoiceId: string) => {
  await from("invoices").update({ status: "confirmed", updated_at: new Date().toISOString() }).eq("id", invoiceId);
  await logActivity("converted_reserved_to_sale", "invoice", invoiceId);
};

// Mark invoice shipped/picked-up. If already paid -> auto-complete.
export const shipInvoice = async (invoiceId: string) => {
  await deductInvoiceStockIfNeeded(invoiceId, "Deducted from invoice (shipped)");
  const now = new Date().toISOString();
  const wasPaid = (await settleInvoiceStatus(invoiceId, { shipped_at: now, updated_at: now }, "paid", "shipped")) === "completed";
  // Shipping is collection, and collection is when the warranty clock starts —
  // a unit paid for on the 1st and picked up on the 10th is covered from the
  // 10th. Only unset dates are filled, so re-shipping cannot restart a cover
  // period that already began.
  await startWarrantyForInvoice(invoiceId);
  await logActivity(wasPaid ? "completed_invoice" : "shipped_invoice", "invoice", invoiceId);
};

// Cancel a Reserved (or any open) invoice: restore stock if previously deducted.
export const cancelInvoice = async (invoiceId: string) => {
  const { data: invRow } = await from("invoices").select("inventory_deducted, branch_id").eq("id", invoiceId).maybeSingle();
  const wasDeducted = !!(invRow as any)?.inventory_deducted;
  const branchId: string | null = (invRow as any)?.branch_id ?? null;
  if (wasDeducted && branchId) {
    const { data: invItems } = await from("invoice_items").select("*").eq("invoice_id", invoiceId);
    for (const invItem of (invItems as any[]) || []) {
      if (!invItem.item_id) continue;
      await applyStockChange({
        itemId: invItem.item_id,
        variationId: invItem.variation_id || null,
        branchId,
        qty: -invItem.quantity,
        referenceId: invoiceId,
        referenceType: "invoice_cancel",
        movementType: "in_po",
        notes: "Restored — invoice cancelled",
      });
    }
  }
  await from("invoices").update({
    status: "cancelled",
    inventory_deducted: false,
    cancelled_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  }).eq("id", invoiceId);
  await removeInvoicePaymentFromLedger(invoiceId);
  await logActivity("cancelled_invoice", "invoice", invoiceId);
};

/** Payment methods that never touch a cash or bank account. */
const NON_LEDGER_PAYMENT_METHODS = ["Credit Card", "Others", "Other"];

/**
 * Resolves a payment method label to a cash account: "Cash" means the petty cash
 * account, any other label is matched against bank account names (GCash, BDO, ...).
 * Returns null for Credit Card / Others, or when no account matches.
 */
const resolvePaymentAccount = async (paymentMethod: string) => {
  if (NON_LEDGER_PAYMENT_METHODS.includes(paymentMethod)) return null;
  // Via the options function, not a direct select: staff cannot read bank accounts
  // but must still be able to post an invoice payment into one.
  const { data } = await _sb.rpc("cash_account_options");
  const accounts = (data as any[]) || [];

  if (paymentMethod === "Cash") {
    return accounts.find((a) => a.account_type === "petty_cash") || null;
  }
  // Trimmed, so a stray space in an account name is not an orphaned payment.
  const wanted = (paymentMethod || "").trim().toLowerCase();
  return accounts.find((a) => (a.name || "").trim().toLowerCase() === wanted) || null;
};

/**
 * Posts the invoice total as an inflow to the account matching the payment method.
 * Silently does nothing for Credit Card / Others or unmatched labels. The unique
 * index on source_invoice_id makes a repeated mark-as-paid a no-op rather than a
 * double-post.
 */
/**
 * `account` is resolved by the caller, so the label is read once, at payment.
 *
 * `receivedOverride` is the figure the person actually typed. Passed in rather
 * than read back off the invoice: the amount that reaches the account should
 * depend on what was entered, not on a column write having landed first.
 */
const postInvoicePaymentToLedger = async (
  invoiceId: string,
  account: { id: string } | null,
  receivedOverride?: number | null,
) => {
  const [actor, { data: inv }, { data: existing }] = await Promise.all([
    currentActor(),
    from("invoices")
      .select("total_amount, amount_received, invoice_date, invoice_number, customers(name)")
      .eq("id", invoiceId)
      .maybeSingle(),
    from("cash_transactions").select("id").eq("source_invoice_id", invoiceId).maybeSingle(),
  ]);
  // What actually reached the account. Usually the total; more when a staff
  // member quoted above the store price and the customer paid that. The total
  // stays the store's price, so sales and profit are untouched by this.
  const received = receivedOverride ?? (inv as any)?.amount_received;
  const amount = Number(received ?? (inv as any)?.total_amount ?? 0);

  // Nothing belongs in the ledger for this invoice — Credit Card, Others, a
  // payment method matching no account, or a zero total. Clear anything a
  // previous payment method left behind rather than stranding it.
  if (!account || amount <= 0) {
    if (existing) await removeInvoicePaymentFromLedger(invoiceId);
    return;
  }

  const entry = {
    account_id: account.id,
    direction: "in",
    amount,
    category: "Invoice Payment",
    payee: (inv as any)?.customers?.name || "",
    reference: (inv as any)?.invoice_number || "",
    notes: `Auto-posted from invoice ${(inv as any)?.invoice_number || invoiceId}`,
  };

  // Already posted: move it rather than skipping it. An invoice edited after
  // payment — a different customer, amount, or payment method — used to leave
  // the money in the original account under the original customer's name,
  // because the repeat insert looked like a harmless duplicate.
  if (existing) {
    // txn_date is deliberately absent: the posting keeps the date the money
    // actually moved. Correcting a customer or an amount afterwards should not
    // shuffle the payment to whenever the correction was made.
    const { error } = await from("cash_transactions")
      .update({ ...entry, updated_at: new Date().toISOString(), updated_by: actor.id, updated_by_email: actor.email })
      .eq("id", (existing as any).id);
    if (error) throw error;
    return;
  }

  const { error } = await from("cash_transactions").insert({
    ...entry,
    // The day the invoice was marked paid, not the day it was raised. An
    // invoice written on the 3rd and settled on the 31st put the money into the
    // bank on the 3rd, so the balance was wrong for four weeks and the ledger
    // disagreed with the statement.
    txn_date: new Date().toISOString().slice(0, 10),
    source_invoice_id: invoiceId,
    created_by: actor.id,
    created_by_email: actor.email,
  });
  if (error) throw error;
};

/** Removes the auto-posted ledger entry for an invoice, if one exists. */
const removeInvoicePaymentFromLedger = async (invoiceId: string) => {
  const { error } = await from("cash_transactions").delete().eq("source_invoice_id", invoiceId);
  if (error) throw error;
  // RLS filters a DELETE rather than refusing it: a row the caller may not
  // delete is simply not deleted, and no error is raised. Recalling an invoice
  // looked like it worked while the payment stayed in the account.
  const { data: left } = await from("cash_transactions")
    .select("id").eq("source_invoice_id", invoiceId).maybeSingle();
  if (left) throw new Error("The invoice's ledger entry could not be removed — it is still in the account.");
};

// Mark invoice as paid - also deducts stock if not yet deducted (handles draft → paid path).
// If invoice was already shipped -> auto-complete instead of "paid".
export const markInvoicePaid = async (
  invoiceId: string,
  payment: {
    payment_method: string;
    payment_reference?: string | null;
    payment_reference_url?: string | null;
    /** Cash that arrived, when it differs from the total. Omit for "the total". */
    amount_received?: number | null;
    /** What the difference was for. Only kept when there is a difference. */
    variance_note?: string | null;
  },
) => {
  await deductInvoiceStockIfNeeded(invoiceId, "Deducted from invoice (paid)");

  // Resolved once, here, and recorded on the invoice. Renaming the account
  // afterwards cannot orphan the payment, because nothing re-reads the label.
  const account = await resolvePaymentAccount(payment.payment_method);

  // Checked, not assumed (settleInvoiceStatus throws). Unchecked, a rejected
  // update looked like success and then quietly undid the payment:
  // amount_received never landed, so the ledger re-read the invoice, found
  // nothing, and banked the invoice total instead of the money that arrived.
  const wasShipped = (await settleInvoiceStatus(invoiceId, {
    payment_method: payment.payment_method,
    payment_account_id: account?.id ?? null,
    payment_reference: payment.payment_reference || null,
    payment_reference_url: payment.payment_reference_url || null,
    amount_received: payment.amount_received ?? null,
    // Tied to the figure it explains: no difference, nothing to explain, so a
    // note left behind by an earlier correction does not linger as a lie.
    payment_variance_note: payment.amount_received == null ? null : (payment.variance_note?.trim() || null),
    updated_at: new Date().toISOString(),
  }, "shipped", "paid")) === "completed";
  // Never let a ledger problem block the invoice itself from being marked paid —
  // but never hide one either. The caller surfaces this, because a payment that
  // silently failed to post is exactly how money goes missing from an account.
  let ledgerWarning: string | undefined;
  try {
    await postInvoicePaymentToLedger(invoiceId, account, payment.amount_received ?? null);
  } catch (e: any) {
    ledgerWarning = e?.message || "The payment could not be posted to the cash ledger.";
    console.warn("Invoice paid, but posting to the cash ledger failed:", e);
  }
  // Genuinely fire-and-forget: not awaited, so the user is never left waiting on
  // an edge-function cold start and a round trip to Telegram. Sent after the
  // ledger post so the balance in the message is the updated one.
  notify("notify-payment", { invoice_id: invoiceId });
  await logActivity(wasShipped ? "completed_invoice" : "marked_invoice_paid", "invoice", invoiceId);
  return { ledgerWarning };
};

// Revert invoice to draft - restore stock only if it was previously deducted
export const revertInvoice = async (invoiceId: string) => {
  const { data: invRow } = await from("invoices").select("inventory_deducted, branch_id").eq("id", invoiceId).maybeSingle();
  const wasDeducted = !!(invRow as any)?.inventory_deducted;
  const branchId: string | null = (invRow as any)?.branch_id ?? null;

  if (wasDeducted && branchId) {
    const { data: invItems } = await from("invoice_items").select("*").eq("invoice_id", invoiceId);
    if (invItems) {
      for (const invItem of invItems as any[]) {
        if (!invItem.item_id) continue;
        await applyStockChange({
          itemId: invItem.item_id,
          variationId: invItem.variation_id || null,
          branchId,
          qty: -invItem.quantity,
          referenceId: invoiceId,
          referenceType: "invoice_revert",
          movementType: "in_po",
          notes: "Reverted from invoice — stock restored",
        });
      }
    }
  }

  await from("invoices").update({
    status: "draft",
    inventory_deducted: false,
    shipped_at: null,
    cancelled_at: null,
    updated_at: new Date().toISOString(),
  }).eq("id", invoiceId);
  await removeInvoicePaymentFromLedger(invoiceId);
  await logActivity("reverted_invoice", "invoice", invoiceId);
};


// Inventory Movements
export const getInventoryMovements = async (itemId?: string): Promise<InventoryMovement[]> =>
  fetchAllRows<InventoryMovement>(() => {
    let query = from("inventory_movements")
      .select("*, items(*)")
      .order("created_at", { ascending: false })
      .order("id", { ascending: false });
    if (itemId) query = query.eq("item_id", itemId);
    return query;
  });

// Dashboard stats
export const getDashboardStats = async (branchId?: string | null) => {
  // Archived items are excluded, as getItems does. Counting them here made
  // Inventory Value disagree with the Inventory page about the same stock.
  const items = await fetchAllRows<any>(() =>
    from("items").select("*").neq("status", "archived").order("id"),
  );

  // Branch-scoped stock: item_branch_stock is the single source of truth.
  // Paged, because this table holds one row per item per branch — a few hundred
  // items across three branches already passes the 1000-row cap, and the
  // shortfall would show up as a quietly smaller Inventory Value.
  const branchStock = await fetchAllRows<{ item_id: string; quantity: number; branch_id: string; cost_price: number | null }>(() => {
    let stockQ = from("item_branch_stock")
      .select("item_id, quantity, branch_id, cost_price")
      .order("id", { ascending: true });
    if (branchId) stockQ = stockQ.eq("branch_id", branchId);
    return stockQ;
  });
  const qtyByItem: Record<string, number> = {};
  for (const r of (branchStock as any[]) || []) {
    qtyByItem[r.item_id] = (qtyByItem[r.item_id] || 0) + Number(r.quantity || 0);
  }

  let recentPOQ = from("purchase_orders").select("*, suppliers(*)").order("created_at", { ascending: false }).limit(5);
  if (branchId) recentPOQ = recentPOQ.eq("branch_id", branchId);
  const { data: recentPOs } = await recentPOQ;
  let recentInvQ = from("invoices").select("*, customers(*)").order("created_at", { ascending: false }).limit(5);
  if (branchId) recentInvQ = recentInvQ.eq("branch_id", branchId);
  const { data: recentInvoices } = await recentInvQ;

  // Outstanding (not fully received) line items from local + overseas POs.
  // Paged: truncation here would understate what is owed to suppliers, which
  // reads as more cash available for purchasing than there really is.
  const openPOItems = await fetchAllRows<any>(() => {
    let openPOQ = from("purchase_order_items")
      .select("item_id, quantity, received_quantity, unit_cost, purchase_orders!inner(po_number, status, branch_id)")
      .neq("purchase_orders.status", "received")
      .order("id", { ascending: true });
    if (branchId) openPOQ = openPOQ.eq("purchase_orders.branch_id", branchId);
    return openPOQ;
  });
  const openOverseasItems = await fetchAllRows<any>(() => {
    let openOverseasQ = from("overseas_purchase_order_items")
      .select("item_id, quantity, received_quantity, unit_cost, overseas_purchase_orders!inner(po_number, status, exchange_rate, branch_id)")
      .neq("overseas_purchase_orders.status", "received")
      .order("id", { ascending: true });
    if (branchId) openOverseasQ = openOverseasQ.eq("overseas_purchase_orders.branch_id", branchId);
    return openOverseasQ;
  });


  const onOrder: Record<string, { localQty: number; overseasQty: number; localPOs: string[]; overseasPOs: string[] }> = {};
  let incomingAssetsValue = 0;   // Goods already shipped (in transit), local + overseas
  let payableAssetsValue = 0;    // Unpaid POs (unpaid / shipped / not yet shipped), local + overseas

  // Goods already paid for that have not arrived yet: an incoming asset.
  //
  // This used to be "shipped" alone, which meant paying a supplier dropped Net
  // Asset Value by the whole payment — the cash left, and the goods it bought
  // counted as nothing until someone changed the status. The same hole swallowed
  // the unreceived half of a partially received PO. What matters is whether the
  // money has gone and the goods have not arrived, not which label the PO wears.
  const LOCAL_SHIPPED = new Set<string>([]);
  const OVERSEAS_SHIPPED = new Set([
    "paid_not_shipped",
    "shipped",
    "partially_received",
    "pending_cargo_adjustment",
    "cargo_adjusted",
  ]);
  // Statuses that mean "not yet paid"
  const OVERSEAS_UNPAID = new Set(["unpaid", "draft", "sent", "shipped_not_paid"]);

  // Local POs: paid on receipt, so every open PO is a payable; shipped ones are also incoming assets
  for (const li of (openPOItems as any[]) || []) {
    const remaining = (li.quantity || 0) - (li.received_quantity || 0);
    if (remaining <= 0) continue;
    const status = li.purchase_orders?.status;
    const value = remaining * Number(li.unit_cost || 0);
    payableAssetsValue += value;
    if (LOCAL_SHIPPED.has(status)) incomingAssetsValue += value;
    if (!li.item_id) continue;
    const e = onOrder[li.item_id] ||= { localQty: 0, overseasQty: 0, localPOs: [], overseasPOs: [] };
    e.localQty += remaining;
    const num = li.purchase_orders?.po_number;
    if (num && !e.localPOs.includes(num)) e.localPOs.push(num);
  }
  // Overseas POs
  for (const li of (openOverseasItems as any[]) || []) {
    const remaining = (li.quantity || 0) - (li.received_quantity || 0);
    if (remaining <= 0) continue;
    const rate = Number(li.overseas_purchase_orders?.exchange_rate || 1);
    const status = li.overseas_purchase_orders?.status;
    const value = remaining * Number(li.unit_cost || 0) * rate;
    if (OVERSEAS_SHIPPED.has(status)) incomingAssetsValue += value;
    if (OVERSEAS_UNPAID.has(status)) payableAssetsValue += value;
    if (!li.item_id) continue;
    const e = onOrder[li.item_id] ||= { localQty: 0, overseasQty: 0, localPOs: [], overseasPOs: [] };
    e.overseasQty += remaining;
    const num = li.overseas_purchase_orders?.po_number;
    if (num && !e.overseasPOs.includes(num)) e.overseasPOs.push(num);
  }

  // Deposits on orders not yet fully paid. The money has left the bank but the
  // goods only count once the PO is paid, so without this every down payment
  // would drop Net Asset Value by its full amount. Paid POs are excluded: their
  // whole value already counts as incoming above.
  // Not fatal, like reserved stock: if this fails (say the payments table has
  // not been created yet) the rest of the dashboard is still worth showing.
  // Logged rather than silent, since Net Asset Value is short by the deposits.
  let depositsValue = 0;
  try {
    const deposits = await fetchAllRows<any>(() => {
      let depQ = from("overseas_po_payments")
        .select("php_amount, overseas_purchase_orders!inner(status, branch_id)")
        .in("overseas_purchase_orders.status", [...OVERSEAS_UNPAID])
        .order("id", { ascending: true });
      if (branchId) depQ = depQ.eq("overseas_purchase_orders.branch_id", branchId);
      return depQ;
    });
    depositsValue = deposits.reduce((s, d) => s + Number(d.php_amount || 0), 0);
  } catch (e) {
    console.error("overseas_po_payments failed; Net Asset Value is short by PO deposits", e);
  }
  incomingAssetsValue += depositsValue;
  // What is still owed on those orders is the balance, not the full total.
  payableAssetsValue = Math.max(payableAssetsValue - depositsValue, 0);

  // Accounts Payable = everything we still owe suppliers
  const accountsPayableValue = payableAssetsValue;
  // Legacy combined "incoming stock" used by charts
  const incomingStockValue = incomingAssetsValue;


  const itemsList = ((items as any[]) || []).map((i: any) => ({ ...i, quantity: qtyByItem[i.id] ?? 0 }));
  // Each branch's stock at that branch's own cost.
  const itemCost = new Map(((items as any[]) || []).map((i: any) => [i.id, Number(i.cost_price || 0)]));
  // Only items in the list, as before (the list leaves out archived ones).
  const totalValue = ((branchStock as any[]) || [])
    .filter((r: any) => itemCost.has(r.item_id))
    .reduce(
      (sum: number, r: any) => sum + Number(r.quantity || 0) * (r.cost_price == null ? itemCost.get(r.item_id)! : Number(r.cost_price)),
      0,
    );

  // Reserving an invoice takes the stock out of item_branch_stock, so it has
  // already left totalValue above. It is still ours until the sale completes,
  // so it is carried at cost — server-side, because invoice_items across all
  // reserved invoices can exceed PostgREST's 1000-row cap and a client-side sum
  // would silently return part of it.
  const { data: reservedValue, error: reservedError } = await supabase.rpc("reserved_stock_value", {
    p_branch_id: branchId ?? null,
  });
  // Deliberately not fatal — the rest of the dashboard is still worth showing —
  // but not silent either: falling back to zero quietly would drop a real asset
  // out of Net Asset Value with nothing to say it had happened.
  if (reservedError) {
    console.error("reserved_stock_value failed; Net Asset Value is short by the reserved stock", reservedError);
  }
  const reservedStockValue = Number(reservedValue || 0);
  const lowStockItems = itemsList
    .filter((i: any) => (i.low_stock_threshold ?? 0) > 0 && i.quantity <= i.low_stock_threshold)
    .map((i: any) => ({ ...i, on_order: onOrder[i.id] || { localQty: 0, overseasQty: 0, localPOs: [], overseasPOs: [] } }));

  // ---- Period sales, gross profit, receivables, open PO count ----
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const iso = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const todayIso = iso(now);
  const monthStartIso = iso(new Date(now.getFullYear(), now.getMonth(), 1));

  const periodSales = async (fromIso: string) => {
    let invQ = from("invoices")
      .select("total_amount")
      .in("status", SOLD_INVOICE_STATUSES)
      .gte("invoice_date", fromIso)
      .lte("invoice_date", todayIso);
    if (branchId) invQ = invQ.eq("branch_id", branchId);
    let onQ = from("online_sales")
      .select("posted_price, quantity")
      .eq("status", "completed")
      .gte("order_date", fromIso)
      .lte("order_date", todayIso);
    if (branchId) onQ = onQ.eq("branch_id", branchId);
    const [{ data: inv }, { data: on }] = await Promise.all([invQ, onQ]);
    const invTotal = ((inv as any[]) || []).reduce((s, r) => s + Number(r.total_amount || 0), 0);
    const onTotal = ((on as any[]) || []).reduce((s, r) => s + Number(r.posted_price || 0) * (r.quantity || 1), 0);
    return invTotal + onTotal;
  };

  const [salesToday, salesThisMonth, receivablesValue] = await Promise.all([
    periodSales(todayIso),
    periodSales(monthStartIso),
    getAccountsReceivable(branchId),
  ]);

  // Gross profit for the current month (invoice line financials). Paged: a busy
  // month can run past 1000 invoice lines, and the truncation would read as a
  // plausibly smaller profit rather than an error.
  const gpRows = await fetchAllRows<{ line_profit: number | null }>(() => {
    let gpQ = from("invoice_item_financials")
      .select("line_profit, invoices!inner(invoice_date, status, branch_id)")
      .gte("invoices.invoice_date", monthStartIso)
      .lte("invoices.invoice_date", todayIso)
      // Same basis as salesThisMonth above: profit on an unpaid order is not
      // earned either, and mixing the two makes the margin look impossible.
      .in("invoices.status", SOLD_INVOICE_STATUSES)
      .order("id", { ascending: true });
    if (branchId) gpQ = gpQ.eq("invoices.branch_id", branchId);
    return gpQ;
  });
  const grossProfitMonth = gpRows.reduce((s, r) => s + Number(r.line_profit || 0), 0);

  // Open purchase orders (local + overseas) count
  let poCountQ = from("purchase_orders").select("id", { count: "exact", head: true }).neq("status", "received");
  if (branchId) poCountQ = poCountQ.eq("branch_id", branchId);
  let opoCountQ = from("overseas_purchase_orders").select("id", { count: "exact", head: true }).neq("status", "received");
  if (branchId) opoCountQ = opoCountQ.eq("branch_id", branchId);
  const [{ count: poCount }, { count: opoCount }] = await Promise.all([poCountQ, opoCountQ]);
  const openPurchaseOrders = (poCount || 0) + (opoCount || 0);

  return {
    totalItems: itemsList.length,
    totalValue,
    reservedStockValue,
    incomingStockValue,
    incomingAssetsValue,
    payableAssetsValue,
    accountsPayableValue,
    totalAssetValue: totalValue + incomingAssetsValue,
    salesToday,
    salesThisMonth,
    grossProfitMonth,
    receivablesValue,
    openPurchaseOrders,
    lowStockItems: lowStockItems as (Item & { on_order: { localQty: number; overseasQty: number; localPOs: string[]; overseasPOs: string[] } })[],
    recentPOs: (recentPOs || []) as PurchaseOrder[],
    recentInvoices: (recentInvoices || []) as Invoice[],
  };
};



// Document sequences
export const getDocumentSequences = async () => {
  const { data, error } = await from("document_sequences").select("*");
  if (error) throw error;
  return data as { id: string; prefix: string; next_number: number; padding: number }[];
};

export const updateDocumentSequence = async (id: string, updates: { prefix?: string; next_number?: number }) => {
  const { error } = await from("document_sequences").update(updates).eq("id", id);
  if (error) throw error;
};

const generateNextNumber = async (seqId: string): Promise<string> => {
  const { data, error } = await from("document_sequences").select("*").eq("id", seqId).single();
  if (error) throw error;
  const seq = data as { prefix: string; next_number: number; padding: number };
  const num = String(seq.next_number).padStart(seq.padding, "0");
  await from("document_sequences").update({ next_number: seq.next_number + 1 }).eq("id", seqId);
  return `${seq.prefix}-${num}`;
};

export const generatePONumber = () => generateNextNumber("purchase_order");
export const generateQuotationNumber = () => generateNextNumber("quotation");
export const generateInvoiceNumber = () => generateNextNumber("invoice");
/**
 * What each item was last ordered at from overseas, per currency.
 *
 * The rules for which order counts as last live in lib/last-overseas-cost,
 * where they can be checked without a database.
 */
export const getLastOverseasCosts = async (): Promise<Record<string, LastCost>> => {
  const rows = await fetchAllRows<any>(() =>
    from("overseas_purchase_order_items")
      .select("item_id, unit_cost, overseas_purchase_orders!inner(order_date, currency, po_number)")
      .not("item_id", "is", null)
      .order("id"),
  );

  return pickLastOverseasCosts(
    rows.map((r: any) => ({
      item_id: r.item_id,
      unit_cost: r.unit_cost,
      order_date: r.overseas_purchase_orders?.order_date ?? null,
      currency: r.overseas_purchase_orders?.currency ?? null,
      po_number: r.overseas_purchase_orders?.po_number ?? null,
    })),
  );
};

export { lastOverseasCostKey } from "@/lib/last-overseas-cost";

export const generateOverseasPONumber = () => generateNextNumber("overseas_purchase_order");
export const generateShopeeOrderNumber = () => generateNextNumber("shopee_order");
export const generateLazadaOrderNumber = () => generateNextNumber("lazada_order");

// Online Sales
/**
 * Order lines already recorded, keyed "order|item|variation", for the orders
 * named. A re-exported date range overlaps the last one; this is how the
 * upload knows which lines it has seen.
 */
export const getExistingOnlineSaleKeys = async (orderNumbers: string[]): Promise<Set<string>> => {
  const keys = new Set<string>();
  const unique = [...new Set(orderNumbers.filter(Boolean))];
  for (let i = 0; i < unique.length; i += 150) {
    const { data, error } = await from("online_sales")
      .select("order_number, item_id, variation_id")
      .in("order_number", unique.slice(i, i + 150));
    if (error) throw error;
    for (const r of (data as any[]) || []) keys.add(`${r.order_number}|${r.item_id ?? ""}|${r.variation_id ?? ""}`);
  }
  return keys;
};

export const getOnlineSales = async (branchId?: string | null): Promise<OnlineSale[]> =>
  fetchAllRows<OnlineSale>(() => {
    let q = from("online_sales")
      .select("*, items(*), item_variations(*)")
      .order("created_at", { ascending: false })
      .order("id", { ascending: false });
    if (branchId) q = q.eq("branch_id", branchId);
    return q;
  });

export const createOnlineSale = async (sale: Partial<OnlineSale>) => {
  const { data, error } = await from("online_sales").insert(sale).select().single();
  if (error) throw error;
  const created = data as OnlineSale;

  // Deduct inventory if linked to an item (variation-aware)
  if (created.item_id) {
    const branchId: string | null = (created as any).branch_id ?? null;
    if (!branchId) throw new Error("Online sale is missing a branch. Select a branch before saving.");
    await applyStockChange({
      itemId: created.item_id,
      variationId: (created as any).variation_id || null,
      branchId,
      qty: created.quantity || 1,
      referenceId: created.id,
      referenceType: "online_sale",
      movementType: "out_online_sale",
      notes: `Sold via ${created.sales_channel} - ${created.order_number}`,
    });
  }
  await logActivity("created_online_sale", "online_sale", created.id, { order_number: created.order_number, channel: created.sales_channel });
  return created;
};

export const updateOnlineSale = async (id: string, sale: Partial<OnlineSale>) => {
  const { data, error } = await from("online_sales").update({ ...sale, updated_at: new Date().toISOString() }).eq("id", id).select().single();
  if (error) throw error;
  return data as OnlineSale;
};

export const returnOnlineSale = async (id: string, status: 'returned' | 'cancelled') => {
  const { data: sale } = await from("online_sales").select("item_id, variation_id, branch_id, order_number, sales_channel, quantity, status").eq("id", id).single();
  if (!sale) throw new Error("Sale not found");
  const s = sale as any;
  if (s.status === 'returned' || s.status === 'cancelled') throw new Error("Sale already returned/cancelled");

  // Restore inventory if linked to an item (variation-aware)
  if (s.item_id && s.branch_id) {
    await applyStockChange({
      itemId: s.item_id,
      variationId: s.variation_id || null,
      branchId: s.branch_id,
      qty: -(s.quantity || 1),
      referenceId: id,
      referenceType: `online_sale_${status}`,
      movementType: "in_po",
      notes: `${status === 'returned' ? 'Returned' : 'Cancelled'} order ${s.order_number} — inventory restored`,
    });
  }

  const { data, error } = await from("online_sales").update({ status, updated_at: new Date().toISOString() }).eq("id", id).select().single();
  if (error) throw error;
  await logActivity(`${status}_online_sale`, "online_sale", id, { order_number: s.order_number });
  return data as OnlineSale;
};

export const deleteOnlineSale = async (id: string) => {
  // Note: deleting an online sale does NOT restore inventory.
  // Use the Return action if stock needs to be replenished.
  const { error } = await from("online_sales").delete().eq("id", id);
  if (error) throw error;
};

// Overseas Purchase Orders
export const getOverseasPurchaseOrders = async (): Promise<OverseasPurchaseOrder[]> => {
  return fetchAllRows<OverseasPurchaseOrder>(() =>
    from("overseas_purchase_orders").select("*, overseas_suppliers(*)")
      .order("created_at", { ascending: false }).order("id"),
  );
};

export const createOverseasPurchaseOrder = async (po: Partial<OverseasPurchaseOrder>) => {
  const { data, error } = await from("overseas_purchase_orders").insert(po).select().single();
  if (error) throw error;
  return data as OverseasPurchaseOrder;
};

/** Overseas PO statuses that mean the supplier has been paid. */
const OVERSEAS_PAID_STATUSES = new Set([
  "paid_not_shipped", "shipped", "partially_received",
  "pending_cargo_adjustment", "cargo_adjusted", "received",
]);

/**
 * Takes an overseas PO's cost out of the account it was paid from, in that
 * account's own currency.
 *
 * The amount is the PO total as ordered — RMB for an RMB order — because that
 * is what actually left Alipay. The ledger already values a foreign outflow at
 * the account's weighted average, so the peso cost follows from the rates
 * actually paid for those units rather than a figure typed into the PO.
 *
 * The PO's exchange_rate is set to that same average, so the PO and the money
 * used to pay it agree. Set only on payment: it records what the order cost,
 * and later purchases at other rates must not rewrite history.
 */
const syncOverseasPoPayment = async (po: OverseasPurchaseOrder, opts: { keepRate?: boolean } = {}) => {
  const accountId = (po as any).paid_from_account_id as string | null;

  const { data: existing } = await from("cash_transactions")
    .select("id, amount, account_id").eq("overseas_po_id", po.id).maybeSingle();

  const paid = OVERSEAS_PAID_STATUSES.has(String(po.status));
  // Down payments already took their share out, each as its own withdrawal.
  // Marking the PO paid settles only the balance — otherwise a deposit would be
  // paid twice, once when it was made and again inside the full total.
  const { data: downRows } = await from("overseas_po_payments")
    .select("amount").eq("po_id", po.id);
  const downPaid = ((downRows as any[]) || []).reduce((s, r) => s + Number(r.amount || 0), 0);
  const balance = Math.max(Number(po.total_amount || 0) - downPaid, 0);

  // In the account's own money: RMB out of Alipay for an RMB order, pesos out
  // of a peso bank at the order's rate. A peso bank used to have the RMB figure
  // taken out as if it were pesos — ¥3,900 left as ₱3,900.
  const { data: account } = accountId
    ? await from("cash_accounts").select("*").eq("id", accountId).maybeSingle()
    : { data: null };
  const foreign = !!account && isForeign(account as CashAccount);
  if (paid && foreign && (account as any).currency !== (po as any).currency) {
    throw new Error(`A ${(po as any).currency} order cannot be paid from a ${(account as any).currency} account. Use a ${(po as any).currency} or peso account.`);
  }
  const amount = foreign
    ? balance
    : Math.round(balance * Number((po as any).exchange_rate || 1) * 100) / 100;

  if (!paid || !accountId || amount <= 0) {
    // Un-paid again, no account named, or deposits already cover it all.
    if (existing) await deleteCashTransaction((existing as any).id);
    return;
  }
  if (existing) {
    // A deposit recorded after the PO was marked paid shrinks the balance, so
    // the settling withdrawal follows it rather than staying at the old figure.
    if (Number((existing as any).amount) !== amount) {
      const { error } = await from("cash_transactions")
        .update({ amount, updated_at: new Date().toISOString() })
        .eq("id", (existing as any).id);
      if (error) throw error;
    }
    return;
  }

  const actor = await currentActor();

  const { data: supplier } = await from("overseas_suppliers")
    .select("name").eq("id", (po as any).supplier_id).maybeSingle();

  const { error } = await from("cash_transactions").insert({
    account_id: accountId,
    txn_date: new Date().toISOString().slice(0, 10),
    direction: "out",
    amount,
    category: "Overseas PO",
    payee: (supplier as any)?.name || "",
    reference: po.po_number || "",
    notes: `Paid overseas PO ${po.po_number || po.id}`,
    overseas_po_id: po.id,
    created_by: actor.id,
    created_by_email: actor.email,
  });
  if (error) throw error;

  // Value the order at what the currency actually cost. Read after the
  // withdrawal, though an outflow is consumed at the average and leaves it
  // unchanged — so this is the same rate the payment was valued at.
  // Unless the rate was chosen when it was marked paid.
  if (foreign && !opts.keepRate) {
    const txns = await getCashTransactions([accountId]);
    const { averageRate } = fxPosition(txns);
    if (averageRate > 0) {
      await from("overseas_purchase_orders")
        .update({ exchange_rate: averageRate, updated_at: new Date().toISOString() })
        .eq("id", po.id);
    }
  }
};

// ---- Overseas PO down payments --------------------------------------------

export const getOverseasPoPayments = async (): Promise<OverseasPoPayment[]> =>
  fetchAllRows<OverseasPoPayment>(() =>
    from("overseas_po_payments")
      .select("*")
      .order("payment_date", { ascending: true })
      .order("id", { ascending: true }),
  );

/**
 * Records a payment toward an overseas PO and takes it out of the account.
 *
 * The peso cost is fixed here, at what the account's currency cost on the day:
 * the deposit sits on the books as an asset until the goods arrive, and valuing
 * it later at another rate would rewrite what it cost.
 */
export const createOverseasPoPayment = async (p: {
  po_id: string;
  amount: number;
  payment_date: string;
  cash_account_id: string | null;
  notes?: string;
}) => {
  const amount = Number(p.amount || 0);
  if (amount <= 0) throw new Error("Enter an amount above zero");

  const { data: po } = await from("overseas_purchase_orders")
    .select("po_number, total_amount, exchange_rate, supplier_id").eq("id", p.po_id).single();
  const rate = Number((po as any)?.exchange_rate || 1);

  // Peso cost of this payment.
  let phpAmount = amount * rate;
  let account: CashAccount | null = null;
  if (p.cash_account_id) {
    const { data } = await from("cash_accounts").select("*").eq("id", p.cash_account_id).maybeSingle();
    account = (data as CashAccount) || null;
    if (account && isForeign(account)) {
      const { averageRate } = fxPosition(await getCashTransactions([account.id]));
      if (averageRate > 0) phpAmount = amount * averageRate;
    } else if (account) {
      // Paid in pesos: the peso cost is the amount itself.
      phpAmount = amount;
    }
  }

  const { data, error } = await from("overseas_po_payments").insert({
    po_id: p.po_id,
    amount,
    payment_date: p.payment_date,
    cash_account_id: p.cash_account_id || null,
    php_amount: Math.round(phpAmount * 100) / 100,
    notes: p.notes || "",
  }).select().single();
  if (error) throw error;
  const created = data as OverseasPoPayment;

  if (account) {
    const { data: supplier } = await from("overseas_suppliers")
      .select("name").eq("id", (po as any)?.supplier_id).maybeSingle();
    const actor = await currentActor();
    const { error: postError } = await from("cash_transactions").insert({
      account_id: account.id,
      txn_date: p.payment_date,
      direction: "out",
      amount,
      category: "Overseas PO",
      payee: (supplier as any)?.name || "",
      reference: (po as any)?.po_number || "",
      notes: p.notes || `Down payment on ${(po as any)?.po_number || "overseas PO"}`,
      overseas_po_payment_id: created.id,
      created_by: actor.id,
      created_by_email: actor.email,
    });
    if (postError) {
      // Do not leave a payment on record whose money never left the account.
      await from("overseas_po_payments").delete().eq("id", created.id);
      throw postError;
    }
  }

  await logActivity("created_overseas_po_payment", "overseas_purchase_order", p.po_id, { amount });

  // If the PO is already marked paid, its settling withdrawal must shrink by
  // what this payment just covered.
  const { data: fresh } = await from("overseas_purchase_orders").select("*").eq("id", p.po_id).single();
  if (fresh) await syncOverseasPoPayment(fresh as OverseasPurchaseOrder);

  return created;
};

export const deleteOverseasPoPayment = async (id: string) => {
  const { data: payment } = await from("overseas_po_payments").select("po_id").eq("id", id).maybeSingle();

  // Take the money back first: once the payment is gone its posting would be
  // unattributable, and ON DELETE SET NULL would strand it in the ledger.
  const { data: posted } = await from("cash_transactions")
    .select("id").eq("overseas_po_payment_id", id).maybeSingle();
  if (posted) await deleteCashTransaction((posted as any).id);

  const { error } = await from("overseas_po_payments").delete().eq("id", id);
  if (error) throw error;
  await logActivity("deleted_overseas_po_payment", "overseas_purchase_order", (payment as any)?.po_id || id);

  // A paid PO's balance grows back by what this payment had covered.
  if (payment) {
    const { data: fresh } = await from("overseas_purchase_orders").select("*").eq("id", (payment as any).po_id).single();
    if (fresh) await syncOverseasPoPayment(fresh as OverseasPurchaseOrder);
  }
};

export const updateOverseasPurchaseOrder = async (
  id: string,
  po: Partial<OverseasPurchaseOrder>,
  /** keepRate: the exchange rate was chosen by hand; do not replace it with the account's average. */
  opts: { keepRate?: boolean } = {},
) => {
  // Detect a status transition into a "shipped" state so we can auto-create a shipment.
  const shippedStatuses = new Set(["shipped", "shipped_not_paid", "sent"]);
  let prevStatus: string | null = null;
  if (po.status && shippedStatuses.has(po.status as string)) {
    const { data: prev } = await from("overseas_purchase_orders").select("status").eq("id", id).single();
    prevStatus = (prev as any)?.status ?? null;
  }

  const { data, error } = await from("overseas_purchase_orders").update({ ...po, updated_at: new Date().toISOString() }).eq("id", id).select().single();
  if (error) throw error;

  const updatedPo = data as OverseasPurchaseOrder;

  // When a PO transitions into a shipped state for the first time, ensure a shipment row exists.
  const becameShipped = po.status && shippedStatuses.has(po.status as string) && !shippedStatuses.has(prevStatus || "");
  if (becameShipped) {
    const { data: existing } = await from("shipment_tracking").select("id").eq("po_id", id).limit(1);
    if (!existing || (existing as any[]).length === 0) {
      await from("shipment_tracking").insert({
        po_id: id,
        status: "in_transit",
        ship_date: new Date().toISOString().slice(0, 10),
        estimated_arrival: (updatedPo as any).expected_delivery || null,
        notes: "Auto-created when PO marked as shipped",
      });
      await logActivity("created_shipment_tracking", "shipment_tracking", id, { auto: true, po_id: id });
    }
  }

  // Keep shipment ETA in sync when the PO's estimated arrival changes.
  if (Object.prototype.hasOwnProperty.call(po, "expected_delivery")) {
    await from("shipment_tracking")
      .update({ estimated_arrival: (po as any).expected_delivery || null, updated_at: new Date().toISOString() })
      .eq("po_id", id);
  }

  // Never let a ledger problem block the PO update itself, but do not hide it
  // either: a payment that silently failed to post is how a balance goes wrong.
  try {
    await syncOverseasPoPayment(updatedPo, opts);
  } catch (e) {
    console.warn("Overseas PO updated, but posting the payment failed:", e);
    // Paying from an account in the wrong currency is something to say, not log.
    if (String((e as any)?.message || "").includes("cannot be paid from")) throw e;
  }

  return updatedPo;
};

export const deleteOverseasPurchaseOrder = async (id: string) => {
  // Drop the withdrawal first: once the PO is gone its posting is
  // unattributable, and ON DELETE SET NULL would strand it in the ledger.
  const { data: posted } = await from("cash_transactions")
    .select("id").eq("overseas_po_id", id).maybeSingle();
  if (posted) await deleteCashTransaction((posted as any).id);

  const { error } = await from("overseas_purchase_orders").delete().eq("id", id);
  if (error) throw error;
};

export const getOverseasPOItems = async (poId: string): Promise<OverseasPurchaseOrderItem[]> => {
  const { data, error } = await from("overseas_purchase_order_items").select("*, items(*)").eq("po_id", poId);
  if (error) throw error;
  return data;
};

export const getAllOverseasPOItems = async (): Promise<OverseasPurchaseOrderItem[]> => {
  return fetchAllRows<OverseasPurchaseOrderItem>(() =>
    from("overseas_purchase_order_items").select("*").order("id"),
  ) as any;
};

export const createOverseasPOItems = async (items: Partial<OverseasPurchaseOrderItem>[]) => {
  const { error } = await from("overseas_purchase_order_items").insert(items);
  if (error) throw error;
};

export const deleteOverseasPOItems = async (poId: string) => {
  const { error } = await from("overseas_purchase_order_items").delete().eq("po_id", poId);
  if (error) throw error;
};

/**
 * Re-point a PO's status at what its lines actually say about receipt.
 *
 * Only `receiveOverseasPO` used to do this, so editing a PO — dropping the one
 * line the supplier forgot to pack, say — left it stuck on "partially
 * received" with nothing left to receive, and the Receive button offered to
 * take the whole order into stock a second time.
 *
 * Deliberately narrow: it moves a PO that is already in a receiving state and
 * leaves anything earlier (unpaid, shipped, …) alone.
 */
export const syncOverseasPOReceiptStatus = async (poId: string) => {
  const { data: poRow } = await from("overseas_purchase_orders").select("status").eq("id", poId).single();
  const prevStatus = (poRow as any)?.status;
  if (prevStatus !== "partially_received" && prevStatus !== "received") return;

  const { data: lines } = await from("overseas_purchase_order_items")
    .select("quantity, received_quantity")
    .eq("po_id", poId);
  const list = (lines as any[]) || [];
  if (list.length === 0) return;

  const allReceived = list.every((l) => Number(l.received_quantity || 0) >= Number(l.quantity || 0));
  const someReceived = list.some((l) => Number(l.received_quantity || 0) > 0);
  const newStatus = allReceived ? "received" : someReceived ? "partially_received" : "shipped";
  if (newStatus === prevStatus) return;

  await from("overseas_purchase_orders")
    .update({ status: newStatus, updated_at: new Date().toISOString() })
    .eq("id", poId);

  if (allReceived) {
    await from("shipment_tracking")
      .update({ status: "delivered", updated_at: new Date().toISOString() })
      .eq("po_id", poId);
  }

  await logActivity("synced_overseas_po_receipt_status", "overseas_purchase_order", poId, { from: prevStatus, to: newStatus });
};

export interface OverseasPOLineInput {
  /** The existing row, when this line is one the PO already had. */
  id?: string;
  item_name: string;
  description: string;
  quantity: number;
  unit_cost: number;
  item_id: string | null;
}

/**
 * Save an edited PO's lines without losing what has already been received.
 *
 * This used to delete every line and insert the lot again, which threw away
 * received_quantity and received_date: a fully received order came back as
 * 0 of 11 items received and could be received all over again, doubling the
 * stock. Existing lines are now updated in place and only the ones the user
 * actually removed are deleted.
 */
export const saveOverseasPOLines = async (poId: string, lines: OverseasPOLineInput[]) => {
  const { data: existingRows } = await from("overseas_purchase_order_items")
    .select("id, received_quantity")
    .eq("po_id", poId);
  const existing = new Map<string, number>(
    ((existingRows as any[]) || []).map((r) => [String(r.id), Number(r.received_quantity || 0)]),
  );

  const keptIds = new Set(lines.map((l) => l.id).filter(Boolean) as string[]);
  const removed = [...existing.keys()].filter((id) => !keptIds.has(id));
  if (removed.length > 0) {
    const { error } = await from("overseas_purchase_order_items").delete().in("id", removed);
    if (error) throw error;
  }

  for (const line of lines) {
    const payload = {
      po_id: poId,
      item_name: line.item_name,
      description: line.description,
      quantity: line.quantity,
      unit_cost: line.unit_cost,
      item_id: line.item_id || null,
    };
    if (line.id && existing.has(line.id)) {
      // Cutting the ordered quantity below what arrived would otherwise leave
      // the line looking over-received for ever.
      const received = Math.min(existing.get(line.id) || 0, line.quantity);
      const { error } = await from("overseas_purchase_order_items")
        .update({ ...payload, received_quantity: received })
        .eq("id", line.id);
      if (error) throw error;
    } else {
      const { error } = await from("overseas_purchase_order_items").insert(payload);
      if (error) throw error;
    }
  }

  await syncOverseasPOReceiptStatus(poId);
};

// Receive an Overseas PO partially: only the line items + quantities specified are added to stock.
// itemsToReceive: list of { poItemId, itemId (nullable for custom), quantity }
// Custom (non-inventory) lines can also be marked received but won't touch stock.
// Lines forEveron don't either: the database adds their value to a receivable
// from Everon as they are marked received (20261225000000_receive_for_everon.sql).
export const receiveOverseasPO = async (
  poId: string,
  itemsToReceive: { poItemId: string; itemId: string | null; quantity: number; location?: "warehouse" | "store"; forEveron?: boolean }[],
  receivedDate?: string,
  branchOverride?: string | null,
) => {
  const rcvDate = receivedDate || new Date().toISOString().split("T")[0];
  const { data: poRow } = await from("overseas_purchase_orders").select("branch_id, status").eq("id", poId).single();
  const originalBranchId: string | null = (poRow as any)?.branch_id ?? null;
  const poBranchId: string | null = branchOverride ?? originalBranchId;
  if (!poBranchId) throw new Error("This PO has no branch assigned. Edit the PO and set its branch before receiving.");

  if (branchOverride && branchOverride !== originalBranchId) {
    await from("overseas_purchase_orders").update({ branch_id: branchOverride, updated_at: new Date().toISOString() }).eq("id", poId);
    await logActivity("changed_overseas_po_branch", "overseas_purchase_order", poId, { from: originalBranchId, to: branchOverride });
  }

  // Everon's lines first: they can be refused, and nothing should have gone
  // into stock by then.
  const ordered = [...itemsToReceive].sort((a, b) => Number(!!b.forEveron) - Number(!!a.forEveron));
  for (const item of ordered) {
    if (item.quantity <= 0) continue;

    const { data: poItem } = await from("overseas_purchase_order_items")
      .select("*")
      .eq("id", item.poItemId)
      .single();
    const prevReceived = ((poItem as any)?.received_quantity || 0);
    const orderedQty = ((poItem as any)?.quantity || 0);
    const newReceived = Math.min(prevReceived + item.quantity, orderedQty);
    const wasForEveron = !!(poItem as any)?.for_everon;
    if (prevReceived > 0 && wasForEveron !== !!item.forEveron) {
      throw new Error(`Part of "${(poItem as any)?.item_name || "this line"}" was already received ${wasForEveron ? "for Everon" : "into stock"}. Undo that first to change it.`);
    }
    const { error: rcvError } = await from("overseas_purchase_order_items")
      .update({
        received_quantity: newReceived,
        received_date: rcvDate,
        // Only named when it matters, so receiving into stock still works on a
        // database without the column.
        ...(wasForEveron !== !!item.forEveron ? { for_everon: !!item.forEveron } : {}),
      })
      .eq("id", item.poItemId);
    if (rcvError) {
      if (item.forEveron && /for_everon/.test(rcvError.message || "")) {
        throw new Error("Receiving for Everon isn't set up in the database yet. Run its SQL first. Nothing was received.");
      }
      throw rcvError;
    }

    if (item.itemId && !item.forEveron) {
      const location = item.location || "warehouse";
      const result = await applyBranchStockRpc({
        itemId: item.itemId,
        branchId: poBranchId,
        location,
        deltaStock: item.quantity,
      });
      const before = location === "store" ? result.st_before : result.wh_before;
      const after = location === "store" ? result.store_quantity : result.warehouse_quantity;

      await recordMovement({
        itemId: item.itemId,
        branchId: poBranchId,
        type: "in_po",
        quantity: item.quantity,
        unit: "pcs",
        location,
        referenceId: poId,
        referenceType: "overseas_purchase_order",
        notes: `Received from overseas PO on ${rcvDate} → ${location}`,
        balanceBefore: before,
        balanceAfter: after,
      });
    }
  }

  const { data: allItems } = await from("overseas_purchase_order_items")
    .select("quantity, received_quantity")
    .eq("po_id", poId);
  const list = (allItems as any[]) || [];
  const allReceived = list.length > 0 && list.every((i) => (i.received_quantity || 0) >= i.quantity);
  const someReceived = list.some((i) => (i.received_quantity || 0) > 0);

  const prevStatus = (poRow as any)?.status || "unpaid";
  const preserved = prevStatus === "received";
  const newStatus = preserved
    ? prevStatus
    : allReceived
      ? "received"
      : someReceived
        ? "partially_received"
        : (prevStatus === "partially_received" ? "shipped" : prevStatus);

  await from("overseas_purchase_orders")
    .update({ status: newStatus, updated_at: new Date().toISOString() })
    .eq("id", poId);

  if (allReceived) {
    await from("shipment_tracking")
      .update({ status: "delivered", actual_arrival: rcvDate, updated_at: new Date().toISOString() })
      .eq("po_id", poId);
  }

  await logActivity("received_overseas_purchase_order", "overseas_purchase_order", poId, { status: newStatus, received_date: rcvDate });
};

/**
 * Stock an overseas PO has put in and not yet taken back, per item, at its
 * branch, from its inventory movements. Null when the PO has no movements at
 * all: it was received before movements were logged, so nothing can be said.
 */
export const overseasPoStockLeft = (
  movements: { item_id: string | null; branch_id: string | null; quantity: number; reference_type: string | null }[],
  branchId: string | null,
): Map<string, number> | null => {
  if (!movements.length) return null;
  const left = new Map<string, number>();
  for (const m of movements) {
    if (!m.item_id || (branchId && m.branch_id !== branchId)) continue;
    const q = Math.abs(Number(m.quantity) || 0);
    const sign = m.reference_type === "overseas_purchase_order_undo" ? -1 : 1;
    left.set(m.item_id, (left.get(m.item_id) ?? 0) + sign * q);
  }
  return left;
};

// Undo Receive for Overseas PO — reverses received quantities per line item and deducts inventory.
// Throws if the reversal would exceed current on-hand inventory.
export const unreceiveOverseasPO = async (
  poId: string,
  itemsToUnreceive: { poItemId: string; itemId: string | null; quantity: number }[],
) => {
  const { data: poRow } = await from("overseas_purchase_orders").select("branch_id").eq("id", poId).single();
  const poBranchId: string | null = (poRow as any)?.branch_id ?? null;

  // Take back only the stock this PO actually put in. A line received as a
  // typed-in name added no stock; linking it to an inventory item afterwards
  // must not make the undo deduct stock that item never got.
  const { data: history } = await from("inventory_movements")
    .select("item_id, branch_id, quantity, reference_type")
    .eq("reference_id", poId)
    .in("reference_type", ["overseas_purchase_order", "overseas_purchase_order_undo"]);
  const stockLeft = overseasPoStockLeft((history as any[]) || [], poBranchId);

  // Everon's lines first, as in receiving: undoing one Everon has paid for is refused.
  const { data: flags } = await from("overseas_purchase_order_items").select("*").eq("po_id", poId);
  const forEveron = new Set(((flags as any[]) || []).filter((l) => l.for_everon).map((l) => String(l.id)));
  const ordered = [...itemsToUnreceive].sort((a, b) => Number(forEveron.has(b.poItemId)) - Number(forEveron.has(a.poItemId)));

  for (const item of ordered) {
    if (item.quantity <= 0) continue;
    const { data: poItem } = await from("overseas_purchase_order_items")
      .select("received_quantity")
      .eq("id", item.poItemId)
      .single();
    const currentReceived = Number((poItem as any)?.received_quantity || 0);
    const undoQty = Math.min(item.quantity, currentReceived);
    if (undoQty <= 0) continue;
    // With no stock history at all for this PO (received before movements
    // were logged), fall back to deducting the full quantity, as before.
    // Goods for Everon never went into stock.
    const intoStock = !!item.itemId && !forEveron.has(item.poItemId);
    const stockQty = !intoStock ? 0 : stockLeft ? Math.min(undoQty, Math.max(0, stockLeft.get(item.itemId) ?? 0)) : undoQty;
    if (intoStock && stockLeft) stockLeft.set(item.itemId, (stockLeft.get(item.itemId) ?? 0) - stockQty);

    if (item.itemId && poBranchId && stockQty > 0) {
      // Read current branch stock
      const { data: ibs } = await from("item_branch_stock")
        .select("warehouse_quantity, store_quantity")
        .eq("item_id", item.itemId)
        .eq("branch_id", poBranchId)
        .maybeSingle();
      const curWh = Number((ibs as any)?.warehouse_quantity || 0);
      const curSt = Number((ibs as any)?.store_quantity || 0);
      const onHand = curWh + curSt;
      if (onHand < stockQty) {
        const { data: nm } = await from("items").select("name").eq("id", item.itemId).single();
        throw new Error(
          `Cannot undo this receipt for "${(nm as any)?.name || "item"}" at this branch (on hand: ${onHand}, needed: ${stockQty}). Please perform a manual inventory adjustment instead.`,
        );
      }
      const fromWh = Math.min(curWh, stockQty);
      const fromSt = stockQty - fromWh;

      if (fromWh > 0) {
        const r = await applyBranchStockRpc({
          itemId: item.itemId,
          branchId: poBranchId,
          location: "warehouse",
          deltaStock: -fromWh,
        });
        await recordMovement({
          itemId: item.itemId,
          branchId: poBranchId,
          type: "in_po",
          quantity: fromWh,
          unit: "pcs",
          location: "warehouse",
          referenceId: poId,
          referenceType: "overseas_purchase_order_undo",
          notes: `Undo receive from overseas PO`,
          balanceBefore: r.wh_before,
          balanceAfter: r.warehouse_quantity,
        });
      }
      if (fromSt > 0) {
        const r = await applyBranchStockRpc({
          itemId: item.itemId,
          branchId: poBranchId,
          location: "store",
          deltaStock: -fromSt,
        });
        await recordMovement({
          itemId: item.itemId,
          branchId: poBranchId,
          type: "in_po",
          quantity: fromSt,
          unit: "pcs",
          location: "store",
          referenceId: poId,
          referenceType: "overseas_purchase_order_undo",
          notes: `Undo receive from overseas PO`,
          balanceBefore: r.st_before,
          balanceAfter: r.store_quantity,
        });
      }
    }

    const newReceived = currentReceived - undoQty;
    const { error: undoError } = await from("overseas_purchase_order_items")
      .update({ received_quantity: newReceived, received_date: newReceived === 0 ? null : undefined })
      .eq("id", item.poItemId);
    if (undoError) throw undoError;
  }

  const { data: allItems } = await from("overseas_purchase_order_items")
    .select("quantity, received_quantity")
    .eq("po_id", poId);
  const list = (allItems as any[]) || [];
  const allReceived = list.length > 0 && list.every((i) => (i.received_quantity || 0) >= i.quantity);
  const someReceived = list.some((i) => (i.received_quantity || 0) > 0);
  const newStatus = allReceived ? "received" : someReceived ? "partially_received" : "shipped";
  await from("overseas_purchase_orders")
    .update({ status: newStatus, updated_at: new Date().toISOString() })
    .eq("id", poId);
  await logActivity("undo_receive_overseas_purchase_order", "overseas_purchase_order", poId, { status: newStatus });
};

// Shipment Tracking
export const getShipments = async (): Promise<ShipmentTracking[]> => {
  return fetchAllRows<ShipmentTracking>(() =>
    from("shipment_tracking").select("*, overseas_purchase_orders(*, overseas_suppliers(*))")
      .order("created_at", { ascending: false }).order("id"),
  );
};

export const createShipment = async (s: Partial<ShipmentTracking>) => {
  const { data, error } = await from("shipment_tracking").insert(s).select().single();
  if (error) throw error;
  return data as ShipmentTracking;
};

export const updateShipment = async (id: string, s: Partial<ShipmentTracking>) => {
  const { data, error } = await from("shipment_tracking").update({ ...s, updated_at: new Date().toISOString() }).eq("id", id).select().single();
  if (error) throw error;
  return data as ShipmentTracking;
};

export const deleteShipment = async (id: string) => {
  const { error } = await from("shipment_tracking").delete().eq("id", id);
  if (error) throw error;
};

// Sales Agents
export const getSalesAgents = async (): Promise<{ id: string; name: string }[]> => {
  return fetchAllRows<any>(() => from("sales_agents").select("*").order("name").order("id"));
};

export const createSalesAgent = async (name: string) => {
  const { data, error } = await from("sales_agents").insert({ name }).select().single();
  if (error) throw error;
  return data;
};

/** Returns last sales agent + last order date for each given customer. */
/**
 * Per customer: when they last paid for an order, and who last served them.
 *
 * The date is the last payment, not the last order raised — an invoice sitting
 * unpaid says the customer owes money, which is the Receivables page's job, not
 * a sign of recent business. Payment date comes from invoice_financials.paid_at,
 * stamped by the database the moment an invoice turns paid or completed; older
 * invoices from before that trigger fall back to their invoice date.
 *
 * The agent is read more widely — any order or even a quotation — because it
 * exists to prefill "who handles this customer", where an unpaid order is still
 * the most recent answer.
 */
export const getCustomerSalesActivity = async (
  customerIds: string[],
): Promise<Record<string, { lastAgent: string | null; lastDate: string | null }>> => {
  const out: Record<string, { lastAgent: string | null; lastDate: string | null }> = {};
  if (!customerIds.length) return out;

  const lastPaid: Record<string, string> = {};
  const lastAgent: Record<string, { date: string; agent: string | null }> = {};
  const noteAgent = (cid: string, date: string | null, agent: string | null) => {
    if (!date) return;
    const cur = lastAgent[cid];
    if (!cur || date > cur.date) lastAgent[cid] = { date, agent };
  };

  // Paged: past a thousand invoices the oldest page would drop out, and a
  // customer whose only orders fell in it would read as never having ordered.
  const invs = await fetchAllRows<any>(() =>
    from("invoices")
      .select("customer_id, sales_agent, invoice_date, status, invoice_financials(paid_at)")
      .in("customer_id", customerIds)
      .in("status", ORDERED_INVOICE_STATUSES)
      .order("invoice_date", { ascending: false })
      .order("id", { ascending: false }),
  );
  for (const r of invs) {
    if (!r.customer_id) continue;
    noteAgent(r.customer_id, r.invoice_date || null, r.sales_agent || null);
    if (!SOLD_INVOICE_STATUSES.includes(r.status)) continue;
    // The embed comes back as a row or a one-element array depending on how
    // PostgREST reads the relationship, so both shapes are handled.
    const fin = Array.isArray(r.invoice_financials) ? r.invoice_financials[0] : r.invoice_financials;
    const paidOn = fin?.paid_at ? String(fin.paid_at).slice(0, 10) : null;
    const date = paidOn || r.invoice_date || null;
    if (date && (!lastPaid[r.customer_id] || date > lastPaid[r.customer_id])) {
      lastPaid[r.customer_id] = date;
    }
  }

  const quotes = await fetchAllRows<any>(() =>
    from("quotations")
      .select("customer_id, sales_agent, quotation_date")
      .in("customer_id", customerIds)
      .order("quotation_date", { ascending: false })
      .order("id", { ascending: false }),
  );
  for (const r of quotes) {
    if (r.customer_id) noteAgent(r.customer_id, r.quotation_date || null, r.sales_agent || null);
  }

  for (const cid of customerIds) {
    const date = lastPaid[cid] || null;
    const agent = lastAgent[cid]?.agent || null;
    if (date || agent) out[cid] = { lastAgent: agent, lastDate: date };
  }
  return out;
};

export interface CustomerOrder {
  id: string;
  invoice_number: string;
  invoice_date: string;
  status: string;
  total_amount: number;
  /** When the money arrived, if it has. */
  paid_on: string | null;
  items: { id: string; name: string; quantity: number; unit_price: number }[];
}

/**
 * Every order a customer has placed, newest first, with the lines on each.
 *
 * Drafts and cancellations are left out: an order that was never issued, or was
 * called off, is not part of what this customer bought.
 */
export const getCustomerOrders = async (customerId: string): Promise<CustomerOrder[]> => {
  if (!customerId) return [];
  const invs = await fetchAllRows<any>(() =>
    from("invoices")
      .select("id, invoice_number, invoice_date, status, total_amount, invoice_financials(paid_at)")
      .eq("customer_id", customerId)
      .in("status", ORDERED_INVOICE_STATUSES)
      .order("invoice_date", { ascending: false })
      .order("id", { ascending: false }),
  );
  if (!invs.length) return [];

  // One query for every line, rather than one per invoice: a long-standing
  // customer would otherwise fire fifty round trips to open a dialog.
  const items = await fetchAllRows<any>(() =>
    from("invoice_items")
      .select("id, invoice_id, quantity, unit_price, item_name, items(name), item_variations(name)")
      .in("invoice_id", invs.map((i) => i.id))
      .order("id", { ascending: true }),
  );
  const byInvoice = new Map<string, CustomerOrder["items"]>();
  for (const li of items) {
    const arr = byInvoice.get(li.invoice_id) || [];
    // A line can name a catalogue item, a variation of one, or nothing at all
    // when it was typed in free-hand.
    const base = li.items?.name || li.item_name || "Item";
    const name = li.item_variations?.name ? `${base} · ${li.item_variations.name}` : base;
    arr.push({ id: li.id, name, quantity: Number(li.quantity || 0), unit_price: Number(li.unit_price || 0) });
    byInvoice.set(li.invoice_id, arr);
  }

  return invs.map((inv) => {
    const fin = Array.isArray(inv.invoice_financials) ? inv.invoice_financials[0] : inv.invoice_financials;
    return {
      id: inv.id,
      invoice_number: inv.invoice_number,
      invoice_date: inv.invoice_date,
      status: inv.status,
      total_amount: Number(inv.total_amount || 0),
      paid_on: fin?.paid_at ? String(fin.paid_at).slice(0, 10) : null,
      items: byInvoice.get(inv.id) || [],
    };
  });
};

/** Returns the most-recently-used sales agent for a single customer. */
export const getLastSalesAgentForCustomer = async (customerId: string): Promise<string | null> => {
  if (!customerId) return null;
  const map = await getCustomerSalesActivity([customerId]);
  return map[customerId]?.lastAgent || null;
};

/** Aggregates accounts receivable (unpaid invoices + manual receivables). */
export const getAccountsReceivable = async (branchId?: string | null): Promise<number> => {
  // Mirrors the Pending Payments page: open, not-yet-paid invoices.
  const invs = await fetchAllRows<any>(() => {
    let invQ = from("invoices").select("total_amount, status")
      .in("status", ["confirmed", "unpaid", "shipped"]).order("id");
    if (branchId) invQ = invQ.eq("branch_id", branchId);
    return invQ;
  });
  const invTotal = invs.reduce((s, r) => s + Number(r.total_amount || 0), 0);
  // Manual receivables have no branch column — only include when viewing all branches.
  let mrTotal = 0;
  if (!branchId) {
    const mr = await fetchAllRows<any>(() =>
      from("manual_receivables").select("amount, status").neq("status", "paid").order("id"),
    );
    mrTotal = mr.reduce((s, r) => s + Number(r.amount || 0), 0);
  }
  return invTotal + mrTotal;
};

/**
 * Daily sales between two ISO dates, split into invoice and online.
 *
 * A sale counts once the customer has paid: invoices in `paid` or `completed`
 * (completed being shipped-then-paid), regardless of shipping. Online orders count
 * on their order date whether or not payment has landed, since the order itself is
 * the sale; only cancelled and returned orders are excluded.
 */
export const getSalesTrend = async (
  fromIso: string,
  toIso: string,
  branchId?: string | null,
): Promise<{ date: string; online: number; invoice: number; total: number }[]> => {
  const online = await fetchAllRows<any>(() => {
    let onlineQ = from("online_sales")
      .select("order_date, posted_price, quantity, branch_id, status")
      .gte("order_date", fromIso)
      .lte("order_date", toIso)
      .not("status", "in", "(cancelled,returned)")
      .order("id");
    if (branchId) onlineQ = onlineQ.eq("branch_id", branchId);
    return onlineQ;
  });

  const invs = await fetchAllRows<any>(() => {
    let invQ = from("invoices")
      .select("invoice_date, total_amount, status, branch_id")
      .gte("invoice_date", fromIso)
      .lte("invoice_date", toIso)
      .in("status", ["paid", "completed"])
      .order("id");
    if (branchId) invQ = invQ.eq("branch_id", branchId);
    return invQ;
  });

  const map: Record<string, { online: number; invoice: number }> = {};
  for (const r of (online as any[]) || []) {
    const k = r.order_date;
    if (!k) continue;
    (map[k] ||= { online: 0, invoice: 0 }).online += Number(r.posted_price || 0) * (r.quantity || 1);
  }
  for (const r of (invs as any[]) || []) {
    const k = r.invoice_date;
    if (!k) continue;
    (map[k] ||= { online: 0, invoice: 0 }).invoice += Number(r.total_amount || 0);
  }
  return Object.entries(map)
    .map(([date, v]) => ({ date, online: v.online, invoice: v.invoice, total: v.online + v.invoice }))
    .sort((a, b) => a.date.localeCompare(b.date));
};

// ==============================
// Admin-only invoice financials
// ==============================
// These reads are gated by RLS on the server — non-admins get an empty
// array back from Supabase and never see cost or profit values.

export interface InvoiceItemFinancial {
  id: string;
  invoice_id: string;
  item_id: string;
  variation_id: string | null;
  cost_snapshot: number;
  quantity: number;
  unit_price: number;
  line_total_cost: number;
  line_profit: number;
}

export interface InvoiceFinancial {
  id: string;
  invoice_id: string;
  total_sales: number;
  total_cost: number;
  total_profit: number;
  profit_margin: number;
  paid_at: string | null;
}

export const getInvoiceItemFinancials = async (invoiceId: string): Promise<InvoiceItemFinancial[]> => {
  const { data, error } = await (supabase as any)
    .from("invoice_item_financials")
    .select("*")
    .eq("invoice_id", invoiceId);
  if (error) return [];
  return (data as InvoiceItemFinancial[]) || [];
};

export const getInvoiceFinancial = async (invoiceId: string): Promise<InvoiceFinancial | null> => {
  const { data, error } = await (supabase as any)
    .from("invoice_financials")
    .select("*")
    .eq("invoice_id", invoiceId)
    .maybeSingle();
  if (error) return null;
  return (data as InvoiceFinancial) || null;
};


// ---------------------------------------------------------------------------
// Finance: cash accounts, cash ledger, owner transactions, payables
// ---------------------------------------------------------------------------

export const getCashAccounts = async (): Promise<CashAccount[]> => {
  const { data, error } = await from("cash_accounts")
    .select("*")
    .order("sort_order", { ascending: true });
  if (error) throw error;
  return data;
};

export const createCashAccount = async (a: Partial<CashAccount>) => {
  const { data, error } = await from("cash_accounts").insert(a).select().single();
  if (error) throw error;
  const created = data as CashAccount;
  await logActivity("created_cash_account", "cash_account", created.id, { name: created.name });
  return created;
};

export const updateCashAccount = async (id: string, a: Partial<CashAccount>) => {
  const { data, error } = await from("cash_accounts")
    .update({ ...a, updated_at: new Date().toISOString() }).eq("id", id).select().single();
  if (error) throw error;
  const updated = data as CashAccount;
  await logActivity("updated_cash_account", "cash_account", id, { name: updated.name });
  return updated;
};

export const deleteCashAccount = async (id: string) => {
  const { error } = await from("cash_accounts").delete().eq("id", id);
  if (error) throw error;
  await logActivity("deleted_cash_account", "cash_account", id);
};

/** Ledger rows, newest first. Pass accountIds to scope to petty cash or banks. */
export const getCashTransactions = async (accountIds?: string[]): Promise<CashTransaction[]> => {
  if (accountIds && !accountIds.length) return [];
  return fetchAllRows<CashTransaction>(() => {
    let q = from("cash_transactions")
      // Only the account name is rendered; joining every account column repeated
      // the whole account row onto each transaction for nothing.
      .select("*, cash_accounts(name)")
      .order("txn_date", { ascending: false })
      .order("created_at", { ascending: false })
      // Unique tiebreak, so two rows sharing a date and timestamp cannot land on
      // both sides of a page boundary.
      .order("id", { ascending: false });
    if (accountIds) q = q.in("account_id", accountIds);
    return q;
  });
};

/**
 * The last few months of entries, a handful of columns each: enough for Quick
 * Add to offer the payees typed most often and to list today's entries,
 * without loading the whole ledger onto a phone.
 */
export const getRecentCashEntries = async (since: string) =>
  fetchAllRows<Pick<CashTransaction, "id" | "account_id" | "txn_date" | "direction" | "amount" | "payee" | "category" | "transfer_group_id" | "source_invoice_id" | "created_at">>(() =>
    from("cash_transactions")
      .select("id, account_id, txn_date, direction, amount, payee, category, transfer_group_id, source_invoice_id, created_at")
      .gte("txn_date", since)
      .order("created_at", { ascending: false })
      .order("id", { ascending: false }),
  );

/**
 * Sends a Telegram notification without blocking the caller.
 *
 * Deliberately not awaited: waiting on an edge-function cold start plus a round
 * trip to Telegram added seconds to recording a payment. The trade-off is that a
 * tab closed within a second of the action may cancel the request and lose that
 * one message — the record itself is already saved by then. Failures are logged
 * to the console rather than surfaced, since they must never interrupt the user.
 */
const notify = (fn: "notify-payment" | "notify-cash" | "notify-inventory", body: Record<string, unknown>) => {
  void supabase.functions
    .invoke(fn, { body })
    .then(({ error }) => {
      if (error) console.warn(`${fn} failed:`, error);
    })
    .catch((e) => console.warn(`${fn} failed:`, e));
};

/**
 * Current user's id and email, for stamping who touched a ledger row.
 *
 * Reads the cached session rather than calling `getUser`, which hits the auth
 * server over the network every time and sat in front of every ledger write.
 * These columns are only an audit stamp — access is enforced by RLS on the
 * server, which trusts the JWT rather than anything sent from here.
 */
const currentActor = async () => {
  const { data: { session } } = await supabase.auth.getSession();
  return { id: session?.user?.id || null, email: session?.user?.email || "" };
};

export const createCashTransaction = async (t: Partial<CashTransaction>) => {
  const actor = await currentActor();
  const { data, error } = await from("cash_transactions")
    .insert({ ...t, created_by: actor.id, created_by_email: actor.email })
    .select().single();
  if (error) throw error;
  const created = data as CashTransaction;
  await logActivity("created_cash_transaction", "cash_transaction", created.id, {
    amount: created.amount, direction: created.direction,
  });
  notify("notify-cash", { transaction_id: created.id });
  return created;
};

export const updateCashTransaction = async (id: string, t: Partial<CashTransaction>) => {
  const actor = await currentActor();
  const { data, error } = await from("cash_transactions")
    .update({ ...t, updated_at: new Date().toISOString(), updated_by: actor.id, updated_by_email: actor.email })
    .eq("id", id).select().single();
  if (error) throw error;
  await logActivity("updated_cash_transaction", "cash_transaction", id);
  // Said out loud, like a new entry: what it was and what it is now.
  notify("notify-cash", { transaction_id: id, edited: true });
  return data as CashTransaction;
};

/**
 * Many lines at once, from an uploaded sheet. One insert, one activity entry,
 * and no per-line announcement: a statement of 200 lines is one event, not 200.
 */
export const bulkCreateCashTransactions = async (rows: Partial<CashTransaction>[]) => {
  if (!rows.length) return [] as CashTransaction[];
  const actor = await currentActor();
  const created: CashTransaction[] = [];
  for (let i = 0; i < rows.length; i += 200) {
    const { data, error } = await from("cash_transactions")
      .insert(rows.slice(i, i + 200).map((r) => ({ ...r, created_by: actor.id, created_by_email: actor.email })))
      .select();
    if (error) throw error;
    created.push(...((data as CashTransaction[]) || []));
  }
  await logActivity("bulk_created_cash_transactions", "cash_transaction", created[0]?.id ?? "", { count: created.length });
  return created;
};

/**
 * The same change on many lines: only the fields given are touched. Each
 * line's edit is still kept by the database (cash_transaction_edits), so the
 * ledger shows what each was before.
 */
export const bulkUpdateCashTransactions = async (
  ids: string[],
  patch: Partial<Pick<CashTransaction, "account_id" | "txn_date" | "category" | "payee" | "reference" | "notes">>,
) => {
  if (!ids.length || !Object.keys(patch).length) return 0;
  const actor = await currentActor();
  let changed = 0;
  for (let i = 0; i < ids.length; i += 150) {
    const { data, error } = await from("cash_transactions")
      .update({ ...patch, updated_at: new Date().toISOString(), updated_by: actor.id, updated_by_email: actor.email })
      .in("id", ids.slice(i, i + 150))
      .select("id");
    if (error) throw error;
    changed += ((data as unknown[]) || []).length;
  }
  await logActivity("bulk_updated_cash_transactions", "cash_transaction", ids[0], { count: changed, fields: Object.keys(patch) });
  return changed;
};

export const deleteCashTransaction = async (id: string) => {
  const { error } = await from("cash_transactions").delete().eq("id", id);
  if (error) throw error;
  await logActivity("deleted_cash_transaction", "cash_transaction", id);
};

/** Move money between two accounts as a linked pair of ledger rows. */
/**
 * Account id/name/type only — no balances. Lets staff pick a bank as a transfer
 * destination or invoice payment method without being able to read bank accounts.
 */
export const getCashAccountOptions = async (): Promise<
  Pick<CashAccount, "id" | "name" | "account_type" | "currency">[]
> => {
  const { data, error } = await _sb.rpc("cash_account_options");
  if (error) throw error;
  return (data as any[]) || [];
};

/**
 * Every active branch, names only. Used for a transfer's destination: stock can
 * be sent to a branch the user does not work at and therefore cannot read.
 */
export const getBranchOptions = async (): Promise<
  { id: string; branch_name: string; branch_code: string }[]
> => {
  const { data, error } = await _sb.rpc("branch_options");
  if (error) throw error;
  return (data as any[]) || [];
};

export const createCashTransfer = async (args: {
  from_account_id: string;
  to_account_id: string;
  amount: number;
  /** Amount landing in the destination when currencies differ; defaults to `amount`. */
  amount_to?: number;
  /** PHP per destination unit, recorded so the weighted average can be maintained. */
  fx_rate?: number | null;
  txn_date: string;
  notes?: string;
}) => {
  // Written by a SECURITY DEFINER function: the destination may be a bank the
  // caller is not allowed to read, so the pair cannot be inserted from here.
  const { data, error } = await _sb.rpc("create_cash_transfer", {
    p_from_account_id: args.from_account_id,
    p_to_account_id: args.to_account_id,
    p_amount: args.amount,
    p_amount_to: args.amount_to ?? args.amount,
    p_fx_rate: args.fx_rate ?? null,
    p_txn_date: args.txn_date,
    p_notes: args.notes || "",
  });
  if (error) throw error;
  await logActivity("created_cash_transfer", "cash_transaction", String(data || ""), { amount: args.amount });
  notify("notify-cash", { transfer_group_id: data });
};

// owner_transactions is no longer read: the owner is a cash account, so paying
// them is a transfer like any other. The table remains as a backup of the
// records copied across in 20260825000000_owner_as_cash_account.sql.

// Paged: a book of post-dated checks passes the 1000-row cap quickly, and a
// short read would hide payables and let the upload re-enter a check.
export const getPayables = async (): Promise<Payable[]> =>
  fetchAllRows<Payable>(() =>
    from("payables")
      .select("*, suppliers(*)")
      .order("due_date", { ascending: true, nullsFirst: false })
      .order("id"),
  );

/**
 * Keeps the cash/bank side of a payable in step with its status.
 *
 * Marking a payable Paid takes the money out of the account it names; anything
 * else — reverting to unpaid, a bounced check, a cancellation — puts it back.
 * Deliberately keyed on `paid` alone: `cleared` is about the check reaching the
 * bank, and posting on both would deduct twice.
 *
 * The posting is a normal cash transaction, so it shows in the ledger, the
 * running balance and the Telegram notification like any other withdrawal.
 * A unique index on payable_id makes the insert the source of truth about
 * whether a payable has already been settled.
 */
const syncPayablePosting = async (p: Payable, paidOn?: string) => {
  const { data: existing } = await from("cash_transactions")
    .select("id, amount, account_id, txn_date").eq("payable_id", p.id).maybeSingle();

  const { shouldPost, accountId, amount } = payablePosting(p as any);

  if (!shouldPost) {
    // Un-paid, bounced or cancelled: the money never left, so take the
    // withdrawal back out of the ledger.
    if (existing) await deleteCashTransaction((existing as any).id);
    return;
  }

  if (existing) {
    // Editing a settled payable — a corrected amount, or a different account —
    // moves the posting with it rather than leaving a stale withdrawal behind.
    const row = existing as any;
    if (Number(row.amount) !== amount || row.account_id !== accountId || (paidOn && row.txn_date !== paidOn)) {
      await updateCashTransaction(row.id, {
        amount, account_id: accountId, ...(paidOn ? { txn_date: paidOn } : {}),
      } as Partial<CashTransaction>);
    }
    return;
  }

  await createCashTransaction({
    account_id: accountId,
    direction: "out",
    amount,
    // The day it was marked paid, so a check settled late still lands in the
    // ledger (and the month's expenses) on the day the money actually moved.
    txn_date: paidOn || new Date().toISOString().slice(0, 10),
    category: p.category || "Payable",
    payee: p.payee,
    reference: p.is_check ? p.check_number || "" : "",
    notes: `Payable settled${p.is_check && p.check_number ? ` · check ${p.check_number}` : ""}`,
    payable_id: p.id,
  } as Partial<CashTransaction>);
};

export const createPayable = async (p: Partial<Payable>) => {
  const { data, error } = await from("payables").insert(p).select().single();
  if (error) throw error;
  const created = data as Payable;
  await logActivity("created_payable", "payable", created.id, {
    payee: created.payee, amount: created.amount,
  });
  // A payable can be entered already settled — a bill paid on the spot.
  await syncPayablePosting(created);
  return created;
};

export const updatePayable = async (id: string, p: Partial<Payable>, opts: { paidOn?: string } = {}) => {
  const { data, error } = await from("payables")
    .update({ ...p, updated_at: new Date().toISOString() }).eq("id", id).select().single();
  if (error) throw error;
  const updated = data as Payable;
  await logActivity("updated_payable", "payable", id, { payee: updated.payee });
  await syncPayablePosting(updated, opts.paidOn);
  return updated;
};

export const deletePayable = async (id: string) => {
  // Drop the withdrawal first: once the payable is gone its posting is
  // unattributable, and ON DELETE SET NULL would strand it in the ledger.
  const { data: posted } = await from("cash_transactions")
    .select("id").eq("payable_id", id).maybeSingle();
  if (posted) await deleteCashTransaction((posted as any).id);

  const { error } = await from("payables").delete().eq("id", id);
  if (error) throw error;
  await logActivity("deleted_payable", "payable", id);
};

/**
 * Set or change the note explaining a payment difference.
 *
 * Separate from marking paid: the money often arrives before anyone knows what
 * the extra was for, and holding up a customer at the counter to find out is
 * worse than filling it in afterwards.
 */
export const setPaymentVarianceNote = async (invoiceId: string, note: string) => {
  const { error } = await from("invoices")
    .update({ payment_variance_note: note.trim() || null, updated_at: new Date().toISOString() })
    .eq("id", invoiceId);
  if (error) throw error;
  await logActivity("updated_payment_variance_note", "invoice", invoiceId);
};

export type MergeCustomersResult = {
  merged: number;
  invoices: number;
  quotations: number;
  receivables: number;
  follow_ups: number;
  prices: number;
};

/**
 * Fold duplicate customer records into one, keeping all of their history.
 *
 * Done in one database function rather than here: invoices are ON DELETE SET
 * NULL, so a half-finished merge would quietly detach orders from any customer.
 */
export const mergeCustomers = async (
  keepId: string,
  mergeIds: string[],
): Promise<MergeCustomersResult> => {
  const losers = mergeIds.filter((id) => id && id !== keepId);
  if (!keepId || losers.length === 0) throw new Error("Pick a customer to keep and at least one to merge in.");

  // Cast: the generated types are regenerated from the database, and this
  // function is newer than the checked-in copy.
  const { data, error } = await (supabase.rpc as any)("merge_customers", {
    p_keep: keepId,
    p_merge: losers,
  });
  if (error) throw error;

  await logActivity("merged_customers", "customer", keepId, { merged_ids: losers });
  return data as unknown as MergeCustomersResult;
};

/**
 * Collects a pending payment into an account.
 *
 * Marking one paid used to change a status and nothing else, so the money never
 * showed up in cash or bank. The posting mirrors an invoice payment: keyed on
 * the receivable, so a second click moves the entry rather than banking it
 * twice, and written through the same rule that lets staff post into an account
 * they cannot read.
 */
export const markManualReceivablePaid = async (
  receivableId: string,
  accountId: string | null,
) => {
  const actor = await currentActor();

  const { data: row } = await from("manual_receivables")
    // "*" rather than naming person_name, so this still works on a database
    // that has not had the column added.
    .select("*, customers(name)")
    .eq("id", receivableId)
    .maybeSingle();

  const amount = Number((row as any)?.amount ?? 0);

  const { error: upErr } = await from("manual_receivables").update({
    status: "paid",
    paid_account_id: accountId,
    paid_at: new Date().toISOString(),
  }).eq("id", receivableId);
  if (upErr) throw upErr;

  // No account chosen, or nothing to bank: leave the ledger alone, and clear
  // any entry an earlier collection left behind.
  if (!accountId || amount <= 0) {
    await from("cash_transactions").delete().eq("source_manual_receivable_id", receivableId);
    await logActivity("marked_receivable_paid", "receivable", receivableId);
    return;
  }

  const entry = {
    account_id: accountId,
    direction: "in",
    amount,
    category: "Receivable Collection",
    payee: (row as any)?.person_name || (row as any)?.customers?.name || "",
    reference: "",
    notes: `Collected pending payment${(row as any)?.description ? `: ${(row as any).description}` : ""}`,
  };

  const { data: existing } = await from("cash_transactions")
    .select("id").eq("source_manual_receivable_id", receivableId).maybeSingle();

  if (existing) {
    // txn_date is left as it was: correcting the account afterwards should not
    // move the money to the day of the correction.
    const { error } = await from("cash_transactions")
      .update({ ...entry, updated_at: new Date().toISOString(), updated_by: actor.id, updated_by_email: actor.email })
      .eq("id", (existing as any).id);
    if (error) throw error;
  } else {
    const { error } = await from("cash_transactions").insert({
      ...entry,
      txn_date: new Date().toISOString().slice(0, 10),
      source_manual_receivable_id: receivableId,
      created_by: actor.id,
      created_by_email: actor.email,
    });
    if (error) throw error;
  }

  await logActivity("marked_receivable_paid", "receivable", receivableId, { account_id: accountId, amount });
};

/** Puts a collected pending payment back to unpaid, taking the money out again. */
export const unmarkManualReceivablePaid = async (receivableId: string) => {
  const { error: delErr } = await from("cash_transactions")
    .delete().eq("source_manual_receivable_id", receivableId);
  if (delErr) throw delErr;

  // RLS filters a DELETE instead of refusing it, so confirm the row is gone
  // rather than trusting a silent success.
  const { data: left } = await from("cash_transactions")
    .select("id").eq("source_manual_receivable_id", receivableId).maybeSingle();
  if (left) throw new Error("The collection could not be removed from the account.");

  const { error } = await from("manual_receivables").update({
    status: "unpaid",
    paid_account_id: null,
    paid_at: null,
  }).eq("id", receivableId);
  if (error) throw error;

  await logActivity("unmarked_receivable_paid", "receivable", receivableId);
};

// ---- Serial numbers and warranty ------------------------------------------
//
// A transfer of ownership, not an inventory movement: these rows say which unit
// left on which invoice, which is the only question a warranty claim ever asks.

const currentUserEmail = async (): Promise<string> => {
  const { data: { user } } = await supabase.auth.getUser();
  return user?.email || "";
};

export const getSoldUnitsForInvoice = async (invoiceId: string): Promise<SoldUnit[]> => {
  const { data, error } = await from("sold_units")
    .select("*")
    .eq("invoice_id", invoiceId)
    .eq("status", "active")
    .order("scanned_at", { ascending: true });
  if (error) throw error;
  return data || [];
};

/**
 * The claim lookup. Matches the serial as stored, because a POE label carries
 * several codes and whichever one staff captured is the one they will present
 * at the counter months later.
 */
export const findUnitBySerial = async (serial: string): Promise<SoldUnit | null> => {
  const trimmed = serial.trim();
  if (!trimmed) return null;
  const { data, error } = await from("sold_units")
    .select("*, items(*), invoices(*, customers(*)), online_sales(id, order_number, order_date, sales_channel, status)")
    .eq("serial", trimmed)
    // Newest first: a serial that was returned and resold has history, and the
    // current owner is the one being asked about.
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  return data || null;
};

/** The active holder of a serial, if any — what makes a duplicate a duplicate. */
export const findActiveUnitBySerial = async (serial: string): Promise<SoldUnit | null> => {
  const trimmed = serial.trim();
  if (!trimmed) return null;
  const { data, error } = await from("sold_units")
    .select("*, invoices(*, customers(*)), online_sales(id, order_number, order_date, sales_channel, status)")
    .eq("serial", trimmed)
    .eq("status", "active")
    .maybeSingle();
  if (error) throw error;
  return data || null;
};

export const recordSoldUnit = async (args: {
  serial: string;
  item_id: string | null;
  /** One of invoice_id or online_sale_id — the sale the unit left on. */
  invoice_id?: string | null;
  invoice_item_id?: string | null;
  online_sale_id?: string | null;
  warranty_months: number;
  /** Set once the invoice ships; null while it is only paid. */
  warranty_starts_at?: string | null;
}): Promise<SoldUnit> => {
  const serial = args.serial.trim();
  const email = await currentUserEmail();
  const { data, error } = await from("sold_units").insert({
    serial,
    item_id: args.item_id,
    invoice_id: args.invoice_id ?? null,
    invoice_item_id: args.invoice_item_id ?? null,
    online_sale_id: args.online_sale_id ?? null,
    warranty_months: args.warranty_months,
    warranty_starts_at: args.warranty_starts_at ?? null,
    scanned_by_email: email,
  }).select().single();
  // The partial unique index is the real guard: two staff recording the same
  // serial at once both pass an application-level check, and only one of them
  // can win here.
  if (error) throw error;
  await from("serial_events").insert({
    sold_unit_id: data.id, serial, event: "assigned",
    invoice_id: args.invoice_id ?? null, online_sale_id: args.online_sale_id ?? null, actor_email: email,
  });
  await logActivity("recorded_serial", "sold_unit", data.id, { serial });
  return data;
};

/**
 * Frees a serial so it can be sold again — a returned unit going back on the
 * shelf, or a mis-scan being undone. Any staff member may, and the event log
 * records who.
 */
export const releaseSoldUnit = async (unitId: string, notes = "") => {
  const email = await currentUserEmail();
  const { data, error } = await from("sold_units").update({
    status: "released", notes, updated_at: new Date().toISOString(),
  }).eq("id", unitId).select().maybeSingle();
  if (error) throw error;
  // A blocked update is not an error to Postgres, just no rows changed. With
  // single() that surfaced as "Cannot coerce the result to a single JSON object".
  if (!data) throw new Error("This serial could not be removed: the database did not allow the change.");
  await from("serial_events").insert({
    sold_unit_id: unitId, serial: data.serial, event: "released",
    invoice_id: data.invoice_id, online_sale_id: data.online_sale_id ?? null, actor_email: email, notes,
  });
  await logActivity("released_serial", "sold_unit", unitId, { serial: data.serial });
};

export const getSerialHistory = async (serial: string): Promise<SerialEvent[]> => {
  const { data, error } = await from("serial_events")
    .select("*")
    .eq("serial", serial.trim())
    .order("created_at", { ascending: false });
  if (error) throw error;
  return data || [];
};

/**
 * Starts the warranty clock on every unit sold on an invoice.
 *
 * Called when the invoice ships, because collection is what the cover period
 * runs from. Idempotent: units that already carry a start date keep it.
 */
export const startWarrantyForInvoice = async (invoiceId: string, onDate?: string) => {
  const date = onDate || new Date().toISOString().slice(0, 10);
  const { error } = await from("sold_units")
    .update({ warranty_starts_at: date, updated_at: new Date().toISOString() })
    .eq("invoice_id", invoiceId)
    .eq("status", "active")
    .is("warranty_starts_at", null);
  if (error) throw error;
};

export type SerialShortfall = Shortfall;

/**
 * What is still unscanned on one invoice — the check that runs at paid or
 * shipped. Reports; it never refuses anything.
 */
export const getSerialShortfall = async (invoiceId: string): Promise<SerialShortfall[]> => {
  // Invoices raised before serial tracking existed are not short of anything.
  const { data: inv } = await from("invoices").select("created_at").eq("id", invoiceId).maybeSingle();
  if (!serialTrackingApplies((inv as { created_at: string } | null)?.created_at)) return [];

  const [lines, units] = await Promise.all([
    getInvoiceItems(invoiceId),
    getSoldUnitsForInvoice(invoiceId),
  ]);
  return shortfallFor(lines as unknown as ShortfallLine[], units);
};

/**
 * Invoice ids that went out short of serials, with how many are missing.
 *
 * Drives the count on the Invoices page. Derived rather than stored, so it
 * clears itself the moment someone records the missing units, and cannot drift
 * out of step with a quantity that was edited after the sale.
 */
export const getInvoicesMissingSerials = async (): Promise<Record<string, number>> => {
  const rows = await fetchAllRows<{ id: string; invoice_id: string; item_id: string | null; quantity: number }>(() =>
    from("invoice_items")
      .select("id, invoice_id, item_id, quantity, items!inner(track_serials), invoices!inner(created_at)")
      .eq("items.track_serials", true)
      // Only invoices raised once serials were being asked for. Without this the
      // whole sales history reported missing serials and buried the real ones.
      .gte("invoices.created_at", SERIAL_TRACKING_SINCE)
      .order("id"),
  );
  if (!rows.length) return {};

  const units = await fetchAllRows<{ id: string; invoice_id: string | null; item_id: string | null; invoice_item_id: string | null }>(() =>
    from("sold_units")
      .select("id, invoice_id, item_id, invoice_item_id")
      .eq("status", "active")
      .order("id"),
  );

  const linesByInvoice = new Map<string, typeof rows>();
  for (const l of rows) {
    const group = linesByInvoice.get(l.invoice_id);
    if (group) group.push(l);
    else linesByInvoice.set(l.invoice_id, [l]);
  }
  const unitsByInvoice = new Map<string, typeof units>();
  for (const u of units) {
    if (!u.invoice_id) continue;
    const group = unitsByInvoice.get(u.invoice_id);
    if (group) group.push(u);
    else unitsByInvoice.set(u.invoice_id, [u]);
  }

  const out: Record<string, number> = {};
  for (const [invoiceId, lines] of linesByInvoice) {
    const held = unitsByInvoice.get(invoiceId) || [];
    const lineOf = lineForUnits(lines, held);
    const counted = new Map<string, number>();
    for (const u of held) {
      const lineId = lineOf.get(u.id);
      if (lineId) counted.set(lineId, (counted.get(lineId) || 0) + 1);
    }
    for (const l of lines) {
      const short = (Number(l.quantity) || 0) - (counted.get(l.id) || 0);
      if (short > 0) out[invoiceId] = (out[invoiceId] || 0) + short;
    }
  }
  return out;
};

// ---------------------------------------------------------------------------
// Serials on online sales. One online_sales row is one product line of an
// order; an order is the rows sharing an order number.
// ---------------------------------------------------------------------------

/** Every line of one online order, as the serials panel and the scan box need it. */
export const getOnlineOrderLines = async (orderNumber: string): Promise<OnlineSale[]> => {
  const key = orderNumber.trim();
  if (!key) return [];
  const { data, error } = await from("online_sales")
    .select("*, items(*), item_variations(*)")
    .eq("order_number", key)
    .order("created_at", { ascending: true })
    .order("id");
  if (error) throw error;
  return (data as OnlineSale[]) || [];
};

/** The serials currently held by these online sale lines. */
export const getSoldUnitsForOnlineSales = async (saleIds: string[]): Promise<SoldUnit[]> => {
  if (!saleIds.length) return [];
  const { data, error } = await from("sold_units")
    .select("*")
    .in("online_sale_id", saleIds)
    .eq("status", "active")
    .order("scanned_at", { ascending: true });
  if (error) throw error;
  return data || [];
};

/**
 * How many serials each online sale line holds, keyed by sale id. The page
 * already has the lines and their products, so this is all it needs to tell
 * which orders are short.
 */
export const getOnlineSaleSerialCounts = async (): Promise<Record<string, number>> => {
  const rows = await fetchAllRows<{ id: string; online_sale_id: string | null }>(() =>
    from("sold_units")
      .select("id, online_sale_id")
      .not("online_sale_id", "is", null)
      .eq("status", "active")
      .order("id"),
  );
  const out: Record<string, number> = {};
  for (const r of rows) if (r.online_sale_id) out[r.online_sale_id] = (out[r.online_sale_id] || 0) + 1;
  return out;
};

/** Every serial currently out with a customer, newest first — the lookup page's list. */
export const getActiveSoldUnits = async (): Promise<SoldUnit[]> =>
  fetchAllRows<SoldUnit>(() =>
    from("sold_units")
      .select("*, items(*), invoices(*, customers(*)), online_sales(id, order_number, order_date, sales_channel, status)")
      .eq("status", "active")
      .order("created_at", { ascending: false })
      .order("id"),
  );

/** Units sold to one customer, newest first — the warranty side of their history. */
export const getSoldUnitsForCustomer = async (customerId: string): Promise<SoldUnit[]> => {
  const { data, error } = await from("sold_units")
    .select("*, items(name), invoices!inner(invoice_number, customer_id)")
    .eq("invoices.customer_id", customerId)
    .eq("status", "active")
    .order("created_at", { ascending: false });
  if (error) throw error;
  return data || [];
};
