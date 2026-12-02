import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import type { CommissionLine } from "@/lib/commission-api";

vi.mock("@/components/InvoiceDetailsDialog", () => ({ default: () => null }));
let role: "admin" | "user" = "admin";
vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ role, user: { id: "u-ger" } }) }));

const line = (over: Partial<CommissionLine>): CommissionLine => ({
  invoice_id: "inv1", invoice_number: "INV--01320", invoice_date: "2026-10-30", paid_on: "2026-11-02",
  customer: "Juan", payment_method: "GCash", payment_account: "GCash", line_id: Math.random().toString(),
  item_id: "it1", item_name: "Shelf", category: null, quantity: 1, unit_price: 100, dp: 100, dp2: 95,
  code: "N", rate: 5, sales: 100, commission: 5, problems: [], ...over,
});

let closing: unknown = null;
let myAgent: unknown = { id: "g", name: "Geraldine", earns_commission: true, petty_cash_account_id: null, user_id: "u-ger" };
const lines: CommissionLine[] = [
  line({ code: "N", sales: 200, quantity: 2, commission: 10 }),
  line({ code: "BD2", unit_price: 94, sales: 94, rate: 2, commission: 1.88, item_name: "Cheap shelf" }),
  line({ code: "B", category: "Brands", sales: 1000, rate: 0.5, commission: 5, item_name: "Hikvision cam" }),
  line({ code: null, rate: null, dp: null, dp2: null, sales: 120, commission: 0, item_name: "BNC Coupler", problems: ["no_dp"] }),
];

vi.mock("@/lib/commission-api", () => ({
  getCommissionAgents: async () => [
    { id: "g", name: "Geraldine", earns_commission: true, petty_cash_account_id: null, user_id: "u-ger" },
    { id: "j", name: "Jomar", earns_commission: false, petty_cash_account_id: null, user_id: null },
  ],
  getMyCommissionAgent: async () => (myAgent),
  getCommissionLines: async () => lines,
  getCommissionAdjustments: async () => [
    { id: "a1", agent_id: "g", month: "2026-11-01", label: "Jason ticket 2x", amount: -5, created_at: "" },
  ],
  getCommissionClosing: async () => closing,
  getUnassignedInvoices: async () => [],
  addCommissionAdjustment: vi.fn(), deleteCommissionAdjustment: vi.fn(),
  closeCommissionMonth: vi.fn(), reopenCommissionMonth: vi.fn(),
}));

import CommissionPage from "./CommissionPage";

const renderPage = () =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter><CommissionPage /></MemoryRouter>
    </QueryClientProvider>,
  );

describe("CommissionPage", () => {
  beforeEach(() => {
    closing = null;
    role = "admin";
    myAgent = { id: "g", name: "Geraldine", earns_commission: true, petty_cash_account_id: null, user_id: "u-ger" };
  });

  it("adds up the month by code, takes off deductions, and flags what was not counted", async () => {
    renderPage();
    expect(await screen.findByText(/^Geraldine · /)).toBeTruthy();
    const total = await screen.findByText("This month's commission");
    // 10 + 1.88 + 5 = 16.88 commission, less 5 = 11.88.
    expect(within(total.closest("tr")!).getByText("₱11.88")).toBeTruthy();
    expect(screen.getAllByText("₱16.88").length).toBeGreaterThan(0);
    expect(screen.getByText("Not counted")).toBeTruthy();
    expect(screen.getAllByText(/No DP and no commission category/).length).toBe(1);
    // Only agents who earn commission are offered.
    expect(screen.queryByText("Jomar")).toBeNull();
  });

  it("shows the lines behind a code when it is clicked", async () => {
    renderPage();
    fireEvent.click((await screen.findAllByText("BD2"))[0]);
    expect((await screen.findAllByText("Cheap shelf")).length).toBe(2);
    expect(screen.getAllByText("INV-01320").length).toBeGreaterThan(0);
  });

  it("shows the saved figures, and says so, once the month is closed", async () => {
    closing = {
      agent_id: "g", month: "2026-11-01", sales: 100, commission: 5, adjustments: 0, total: 5,
      summary: [], lines: [line({})], adjustment_lines: [], closed_at: "2026-11-30T10:00:00Z", closed_by_email: "boss@x",
    };
    renderPage();
    expect(await screen.findByText("Closed")).toBeTruthy();
    expect(screen.getByText("Reopen month")).toBeTruthy();
    // Live invoices (16.88) no longer match what was saved (5.00).
    expect(await screen.findByText(/The invoices have changed since this month was closed/)).toBeTruthy();
  });

  it("sums up customers and orders, and lists every product sold", async () => {
    renderPage();
    const orders = await screen.findByText("Orders");
    expect(within(orders.parentElement!).getByText("1")).toBeTruthy();
    expect(screen.getByText("Products sold")).toBeTruthy();
    // Shelf, Cheap shelf, the cam and the coupler.
    expect(screen.getByText("4 products")).toBeTruthy();
    expect(screen.getByText("not counted")).toBeTruthy();
  });

  it("shows an agent their own commission, read only: no picker, no profit", async () => {
    role = "user";
    renderPage();
    expect(await screen.findByText(/^Geraldine · /)).toBeTruthy();
    expect(screen.getByText("My Sales")).toBeTruthy();
    expect(await screen.findByText("This month's commission")).toBeTruthy();
    expect(screen.getAllByText("Commission").length).toBeGreaterThan(0);
    // Their deductions show in the summary, but they cannot add or close.
    expect(await screen.findByText("Jason ticket 2x")).toBeTruthy();
    expect(screen.queryByText("Close month")).toBeNull();
    expect(screen.queryByText("Reopen month")).toBeNull();
    expect(screen.queryByText("Deductions and additions")).toBeNull();
    expect(screen.queryByText("Needs a look")).toBeNull();
    expect(screen.queryByText("Agent")).toBeNull();
    expect(screen.queryByText("Profit")).toBeNull();
  });

  it("tells an agent whose login is not tied to anyone", async () => {
    role = "user";
    myAgent = null;
    renderPage();
    expect(await screen.findByText(/Your login is not tied to a sales agent yet/)).toBeTruthy();
  });
});
