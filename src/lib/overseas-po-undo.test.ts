import { describe, it, expect, vi } from "vitest";

vi.mock("@/integrations/supabase/client", () => ({ supabase: {} }));

import { overseasPoStockLeft } from "./api";

describe("overseasPoStockLeft", () => {
  it("counts what the PO put in, less what was undone, at its branch", () => {
    const left = overseasPoStockLeft([
      { item_id: "a", branch_id: "b1", quantity: 100, reference_type: "overseas_purchase_order" },
      { item_id: "a", branch_id: "b1", quantity: 30, reference_type: "overseas_purchase_order_undo" },
      { item_id: "a", branch_id: "b2", quantity: 50, reference_type: "overseas_purchase_order" },
    ], "b1")!;
    expect(left.get("a")).toBe(70);
  });

  it("an item linked after receiving got nothing", () => {
    const left = overseasPoStockLeft([
      { item_id: "a", branch_id: "b1", quantity: 100, reference_type: "overseas_purchase_order" },
    ], "b1")!;
    expect(left.get("new-item") ?? 0).toBe(0);
  });

  it("no history at all: unknown", () => {
    expect(overseasPoStockLeft([], "b1")).toBeNull();
  });
});
