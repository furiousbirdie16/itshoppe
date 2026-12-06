import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { ReceiptCostReview } from "./ReceiptCostReview";
import type { ReceiptCostRow } from "@/lib/receipt-cost";

const pdu: ReceiptCostRow = {
  itemId: "pdu", itemName: "PDU (6gang)", receiving: 50, foreignCost: 12, currentRmb: 11, rmbChanges: true,
  units: 50, cargoPerUnit: 6.08, currentCost: 112.78, stockBefore: 20,
};
const firstImport: ReceiptCostRow = {
  itemId: "new", itemName: "PDU (8gang)", receiving: 30, foreignCost: 18, currentRmb: 0, rmbChanges: true,
  units: 30, cargoPerUnit: null, currentCost: 0, stockBefore: 0,
};

const setup = (rows: ReceiptCostRow[]) => {
  const onConfirm = vi.fn();
  render(<ReceiptCostReview rows={rows} currency="RMB" rate={9.7} pending={false} onBack={vi.fn()} onConfirm={onConfirm} />);
  return onConfirm;
};

describe("ReceiptCostReview", () => {
  it("updates the RMB cost and the averaged PHP cost by default", () => {
    const onConfirm = setup([pdu]);
    expect(screen.getByText("₱119.71")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Receive & update 1 cost/ }));
    expect(onConfirm).toHaveBeenCalledWith([{ item_id: "pdu", rmb_cost: 12, new_cost: 119.7086, units: 50, landed: 122.48 }]);
  });

  it("can keep both costs as they are", () => {
    const onConfirm = setup([pdu]);
    for (const box of screen.getAllByRole("checkbox")) fireEvent.click(box);
    fireEvent.click(screen.getByRole("button", { name: "Receive, keep costs" }));
    expect(onConfirm).toHaveBeenCalledWith([]);
  });

  it("leaves the PHP cost of a first import until a cargo figure is entered", () => {
    const onConfirm = setup([firstImport]);
    fireEvent.click(screen.getByRole("button", { name: /Receive & update 1 cost/ }));
    expect(onConfirm).toHaveBeenLastCalledWith([{ item_id: "new", rmb_cost: 18, new_cost: null, units: null, landed: null }]);

    fireEvent.change(screen.getByLabelText("Cargo per piece for PDU (8gang)"), { target: { value: "5" } });
    fireEvent.click(screen.getByRole("button", { name: /Receive & update 1 cost/ }));
    expect(onConfirm).toHaveBeenLastCalledWith([{ item_id: "new", rmb_cost: 18, new_cost: 179.6, units: 30, landed: 179.6 }]);
  });
});
