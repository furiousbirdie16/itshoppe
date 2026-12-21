import { describe, expect, it } from "vitest";
import { discountColumns, discountText, loadDiscount, netPrice, parseDiscount } from "./line-discount";

describe("parseDiscount", () => {
  it("is nothing when left blank or zero", () => {
    expect(parseDiscount("", "pct", 1000)).toEqual({ perUnit: 0, saved: null });
    expect(parseDiscount("0", "peso", 1000)).toEqual({ perUnit: 0, saved: null });
  });

  it("takes a percent of the price, or pesos off each unit", () => {
    expect(parseDiscount("10", "pct", 1000)).toEqual({ perUnit: 100, saved: "10%" });
    expect(parseDiscount("12.5%", "pct", 999)).toEqual({ perUnit: 124.88, saved: "12.5%" });
    expect(parseDiscount("50", "peso", 1000)).toEqual({ perUnit: 50, saved: "50" });
    expect(parseDiscount("1,200", "peso", 5000)).toEqual({ perUnit: 1200, saved: "1200" });
  });

  it("refuses negatives and more than the whole price", () => {
    expect(parseDiscount("-5", "peso", 100).error).toBeTruthy();
    expect(parseDiscount("101", "pct", 100).error).toBeTruthy();
    expect(parseDiscount("150", "peso", 100).error).toBeTruthy();
    expect(parseDiscount("abc", "pct", 100).error).toBeTruthy();
  });
});

describe("netPrice", () => {
  it("is the price after the discount", () => {
    expect(netPrice(1000, "10", "pct")).toBe(900);
    expect(netPrice(1000, "50", "peso")).toBe(950);
    expect(netPrice(1000, "", "pct")).toBe(1000);
    expect(netPrice(100, "100", "pct")).toBe(0);
  });
});

describe("saving and loading", () => {
  it("saves the extra columns only when there is a discount", () => {
    expect(discountColumns(1000, "", "pct")).toEqual({});
    expect(discountColumns(1000, "10", "pct")).toEqual({ list_price: 1000, discount: "10%" });
    expect(discountColumns(1000, "50", "peso")).toEqual({ list_price: 1000, discount: "50" });
  });

  it("loads a line back as it was typed", () => {
    expect(loadDiscount({ unit_price: 900, list_price: 1000, discount: "10%" })).toEqual({ price: 1000, value: "10", mode: "pct" });
    expect(loadDiscount({ unit_price: 950, list_price: 1000, discount: "50" })).toEqual({ price: 1000, value: "50", mode: "peso" });
    expect(loadDiscount({ unit_price: 1000 })).toEqual({ price: 1000, value: "", mode: "pct" });
  });

  it("shows the discount as a percent or an amount", () => {
    const peso = (n: number) => `₱${n.toFixed(2)}`;
    expect(discountText("10%", peso)).toBe("10%");
    expect(discountText("50", peso)).toBe("₱50.00");
    expect(discountText(null, peso)).toBe("");
  });
});
