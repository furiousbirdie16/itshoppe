import { beforeEach, describe, expect, it, vi } from "vitest";

// A tiny stand-in for the database: enough for one PO, its lines and stock moves.
const h = vi.hoisted(() => ({ tables: {} as Record<string, any[]>, rpc: [] as any[] }));
vi.mock("@/integrations/supabase/client", () => {
  const from = (name: string) => {
    const filters: ((r: any) => boolean)[] = [];
    let patch: any = null;
    const run = () => {
      const rows = (h.tables[name] ||= []).filter((r) => filters.every((f) => f(r)));
      if (patch) for (const r of rows) for (const [k, v] of Object.entries(patch)) if (v !== undefined) r[k] = v;
      return rows.map((r) => ({ ...r }));
    };
    const q: any = {
      select: () => q, order: () => q, limit: () => q,
      eq: (k: string, v: any) => { filters.push((r) => r[k] === v); return q; },
      in: (k: string, v: any[]) => { filters.push((r) => v.includes(r[k])); return q; },
      update: (p: any) => { patch = p; return q; },
      insert: (r: any) => { (h.tables[name] ||= []).push(...[r].flat()); return q; },
      single: async () => ({ data: run()[0] ?? null, error: null }),
      maybeSingle: async () => ({ data: run()[0] ?? null, error: null }),
      then: (ok: any, no: any) => Promise.resolve({ data: run(), error: null }).then(ok, no),
    };
    return q;
  };
  return {
    supabase: {
      from,
      rpc: async (fn: string, args: any) => {
        h.rpc.push({ fn, args });
        return { data: { wh_before: 0, st_before: 0, warehouse_quantity: 0, store_quantity: 0 }, error: null };
      },
      auth: { getUser: async () => ({ data: { user: null } }), getSession: async () => ({ data: { session: null } }) },
    },
  };
});

import { receiveOverseasPO, unreceiveOverseasPO } from "./api";

const line = (id: string) => h.tables.overseas_purchase_order_items.find((l) => l.id === id);

beforeEach(() => {
  h.rpc.length = 0;
  h.tables = {
    overseas_purchase_orders: [{ id: "po", branch_id: "ges", status: "shipped" }],
    overseas_purchase_order_items: [
      { id: "mine", po_id: "po", item_id: "i1", quantity: 10, received_quantity: 0, for_everon: false },
      { id: "everon", po_id: "po", item_id: "i2", quantity: 1500, received_quantity: 0, for_everon: false },
    ],
    item_branch_stock: [{ item_id: "i2", branch_id: "ges", warehouse_quantity: 2000, store_quantity: 0 }],
  };
});

describe("receiving for Everon", () => {
  it("marks the line received and adds only the other one to stock", async () => {
    await receiveOverseasPO("po", [
      { poItemId: "mine", itemId: "i1", quantity: 10 },
      { poItemId: "everon", itemId: "i2", quantity: 1500, forEveron: true },
    ]);
    expect(line("everon")).toMatchObject({ received_quantity: 1500, for_everon: true });
    expect(line("mine")).toMatchObject({ received_quantity: 10, for_everon: false });
    expect(h.rpc).toHaveLength(1);
    expect(JSON.stringify(h.rpc[0].args)).toContain("i1");
    expect(h.tables.overseas_purchase_orders[0].status).toBe("received");
  });

  it("undoing it takes nothing out of stock, even with plenty on hand", async () => {
    await receiveOverseasPO("po", [{ poItemId: "everon", itemId: "i2", quantity: 1500, forEveron: true }]);
    await unreceiveOverseasPO("po", [{ poItemId: "everon", itemId: "i2", quantity: 1500 }]);
    expect(line("everon").received_quantity).toBe(0);
    expect(h.rpc).toHaveLength(0);
  });

  it("won't split one line between Everon and stock", async () => {
    await receiveOverseasPO("po", [{ poItemId: "everon", itemId: "i2", quantity: 500, forEveron: true }]);
    await expect(receiveOverseasPO("po", [{ poItemId: "everon", itemId: "i2", quantity: 500 }])).rejects.toThrow(/already received for Everon/);
    expect(h.rpc).toHaveLength(0);
  });
});
