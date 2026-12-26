import { describe, expect, it, vi } from "vitest";

vi.mock("@/integrations/supabase/client", () => ({ supabase: {} }));

import { lineIsForEveron } from "./everon-po-link";

const sent = { everon_po_number: "PO-2026-0001", everon_excluded_line_ids: ["mine"] };

describe("lineIsForEveron", () => {
  it("follows the PO: Everon's when sent, except the lines left out", () => {
    expect(lineIsForEveron(sent, { id: "a" })).toBe(true);
    expect(lineIsForEveron(sent, { id: "mine" })).toBe(false);
    expect(lineIsForEveron({}, { id: "a" })).toBe(false);
  });
  it("a tick by hand wins either way", () => {
    expect(lineIsForEveron(sent, { id: "a" }, false)).toBe(false);
    expect(lineIsForEveron({}, { id: "a" }, true)).toBe(true);
  });
  it("is settled once part of the line is received", () => {
    expect(lineIsForEveron(sent, { id: "a", received_quantity: 5, for_everon: false }, true)).toBe(false);
    expect(lineIsForEveron({}, { id: "a", received_quantity: 5, for_everon: true }, false)).toBe(true);
  });
});
