import { describe, expect, it } from "vitest";
import * as XLSX from "xlsx";
import {
  applyMarkup,
  buildGroupLookup,
  parsePriceCell,
  parsePriceListWorkbook,
  quoteLineName,
  keepSheets,
  roundUpToTen,
  sheetDefaults,
  sortByPrice,
  splitDescription,
  visiblePriceKeys,
  type PriceGroup,
} from "@/lib/price-list";

function book(sheets: Record<string, unknown[][]>, merges: Record<string, XLSX.Range[]> = {}) {
  const wb = XLSX.utils.book_new();
  for (const [name, rows] of Object.entries(sheets)) {
    const ws = XLSX.utils.aoa_to_sheet(rows);
    if (merges[name]) ws["!merges"] = merges[name];
    XLSX.utils.book_append_sheet(wb, ws, name);
  }
  return wb;
}

describe("parsePriceCell", () => {
  it("reads numbers and numeric text, rounded to centavos", () => {
    expect(parsePriceCell(1269.2699040000002)).toBe(1269.27);
    expect(parsePriceCell("3,120.36524")).toBe(3120.37);
    expect(parsePriceCell("₱ 550")).toBe(550);
  });
  it("ignores blanks, words and zero", () => {
    expect(parsePriceCell(null)).toBeNull();
    expect(parsePriceCell("TBA")).toBeNull();
    expect(parsePriceCell(0)).toBeNull();
  });
});

describe("parsePriceListWorkbook", () => {
  it("reads a plain sheet and skips group label rows", () => {
    const r = parsePriceListWorkbook(book({
      colorVu: [
        ["Model", "Appearance", "Descriptions", "SDP NEW\r\n(PHP)", "MSRP  NEW\r\n(PHP)"],
        ["DF3T "],
        ["DS-2CE10DF3T-PF", null, "2M BSI CMOS Sensor,Outdoor mini Bullet", 1269.27, 2538.54],
      ],
    }));
    expect(r.rows).toMatchObject([
      { model: "DS-2CE10DF3T-PF", description: "2M BSI CMOS Sensor,Outdoor mini Bullet", category: "colorVu", sdp: 1269.27, keywords: "" },
    ]);
    expect(r.categories).toEqual(["colorVu"]);
  });

  it("finds headings below a note row and prefers the order model", () => {
    const r = parsePriceListWorkbook(book({
      "1 Series": [
        ["Confidential file only for INTERNAL USE!"],
        ["Basic Model", "Description", "Order Model", "SDP (PHP)", "MSRP (PHP)"],
        ["DS-2CD1047G2", "4MP bullet", "DS-2CD1047G2-LUF", "3120.36", "6240.73"],
      ],
    }));
    expect(r.rows[0].model).toBe("DS-2CD1047G2-LUF");
    expect(r.rows[0].sdp).toBe(3120.36);
  });

  it("copies merged descriptions onto every row they cover", () => {
    const r = parsePriceListWorkbook(
      book({
        S: [
          ["Basic Model", "Description", "Order Model", "SDP", "MSRP"],
          ["DS-1", "4MP warm light", "DS-1-LUF", 100, 200],
          [null, null, "DS-1-L", 90, 180],
        ],
      }, { S: [{ s: { r: 1, c: 1 }, e: { r: 2, c: 1 } }] }),
    );
    expect(r.rows.map((x) => [x.model, x.description])).toEqual([
      ["DS-1-LUF", "4MP warm light"],
      ["DS-1-L", "4MP warm light"],
    ]);
  });

  it("follows headings that come again halfway down, with model after description", () => {
    const r = parsePriceListWorkbook(book({
      Turnstiles: [
        ["Model name", "Picture", "Descriptions"],
        ["DS-K3G501 Series", null, "More than 35 passage frequency"],
        ["Verification Type", "Width", "Type", "Model", "Dealer Price\r\n(PHP Vat-ex)", "MSRP", "Remark"],
        ["card solution", "550mm", "Right", "DS-K3G501CLX-R/Dm55", "48964.5", "97929", "Price increase"],
      ],
    }));
    expect(r.rows).toMatchObject([
      { model: "DS-K3G501CLX-R/Dm55", description: "card solution · 550mm · Right", category: "Turnstiles", sdp: 48964.5, keywords: "Right" },
    ]);
  });

  it("reports sheets with no prices and keeps a repeated part once", () => {
    const r = parsePriceListWorkbook(book({
      Fiber: [["Model", "Description"], ["FO-1", "patch cord"]],
      LED: [
        ["Models for SPEC", "Description", "Order Module", "Description", "SDP NEW"],
        ["DS-D4009", "Pitch 0.93mm", "DS-D4009/A", "LED module", 20942.15],
        ["DS-D4009", "Pitch 0.93mm", "DS-D40W-2F", "Cabinet", 6326.09],
        ["DS-D4012", "Pitch 1.25mm", "DS-D40W-2F", "Cabinet", 6326.09],
      ],
    }));
    expect(r.skipped).toEqual([{ sheet: "Fiber", reason: "No models with a price" }]);
    expect(r.rows.map((x) => x.model)).toEqual(["DS-D4009/A", "DS-D40W-2F"]);
    expect(r.rows[0].description).toBe("Pitch 0.93mm · LED module");
  });

  it("does not run out of room on a sheet that claims thousands of columns", () => {
    const wb = book({ Wide: [["Model", "SDP"], ["M-1", 10]] });
    wb.Sheets.Wide["!ref"] = "A1:XFA58";
    expect(parsePriceListWorkbook(wb).rows).toHaveLength(1);
  });
});

describe("multi-price lists (TP-Link)", () => {
  const head = ["Image", "Model No.", "Description", "VIP Price \r\nVAT Ex\r\n（PHP）", "Special\r\nDP\r\nVAT Ex", "Bottom Price VAT Ex", "SRP\r\nVAT Ex", "Warranty", "Comment"];
  it("keeps all four prices and takes the category from section rows", () => {
    const r = parsePriceListWorkbook(book({
      "SMB Networking": [
        head,
        ["PoE Switch"],
        [null, "GE POE"],
        [null, "TL-SG1005P", "5-Port Gigabit Desktop Switch with 4-Port PoE+", "1620", "1750", "2490", "2590", "60 months", null],
        [null, "EAP115-Wall", "300Mbps Wall-Plate Access Point", "1100", "1200", "1590", "1690", "24 months", "EOL"],
        [null, "DS-P7001-01", "1-port GPON OLT", "18000", "19800", "26990", "26990", "60 months", "↑"],
      ],
    }));
    expect(r.priceColumns).toEqual(["vip", "dealer", "bottom", "srp"]);
    expect(r.categories).toEqual(["PoE Switch"]);
    expect(r.rows[0]).toMatchObject({
      model: "TL-SG1005P",
      description: "5-Port Gigabit Desktop Switch with 4-Port PoE+",
      category: "PoE Switch",
      sdp: 1620,
      keywords: "GE POE · SMB Networking",
      prices: { vip: 1620, dealer: 1750, bottom: 2490, srp: 2590 },
      warranty: "60 months",
      tags: [],
    });
    expect(r.rows[1].tags).toEqual(["eol"]);
    expect(r.rows[2].tags).toEqual(["price_up"]);
  });

  it("skips tables of price changes", () => {
    const r = parsePriceListWorkbook(book({
      "SDP Price Changes": [
        ["Model", "New SDP Price", "New SRP", "Previous SDP Price"],
        ["DS-P7001-01", "19800", "26990", "15000"],
      ],
      "VIP Price Changes": [
        ["Model", "New VIP Price", "New Online Bottom Price", "New SRP", "Previous VIP Price"],
        ["DS-P7001-01", "18000", "26990", "26990", "14000"],
      ],
    }));
    expect(r.rows).toEqual([]);
    expect(r.skipped.map((x) => x.sheet)).toEqual(["SDP Price Changes", "VIP Price Changes"]);
  });

  it("shows staff only Bottom and SRP, admins all four", () => {
    const cols = ["vip", "dealer", "bottom", "srp"];
    expect(visiblePriceKeys(cols, true)).toEqual(["vip", "dealer", "bottom", "srp"]);
    expect(visiblePriceKeys(cols, false)).toEqual(["bottom", "srp"]);
  });

  it("leaves one-price lists as they were", () => {
    const r = parsePriceListWorkbook(book({ NVR: [["Model", "Description", "SDP"], ["DS-7608NI", "8-ch", 4783.32]] }));
    expect(r.priceColumns).toEqual([]);
    expect(r.rows[0].prices).toBeUndefined();
  });
});

describe("selling price", () => {
  it("rounds up to the next ten pesos", () => {
    expect(roundUpToTen(1519.27)).toBe(1520);
    expect(roundUpToTen(1520)).toBe(1520);
    expect(roundUpToTen(1520.01)).toBe(1530);
  });
  it("adds a fixed amount or a percent", () => {
    expect(applyMarkup(1269.27, "amount", 250)).toBe(1520);
    expect(applyMarkup(1000, "percent", 15)).toBe(1150);
    // 1.1 * 1000 is 1100.0000000000002 in floating point; still ₱1,100.
    expect(applyMarkup(1000, "percent", 10)).toBe(1100);
  });

  const g = (id: string, name: string, isDefault = false): PriceGroup => ({
    id, brand: "Hikvision", name, markup_type: "amount", markup_value: 0, is_default: isDefault, sort_order: 0,
  });

  it("uses the category's group, then the brand's default", () => {
    const groups = [g("cctv", "CCTV"), g("else", "Everything else", true), { ...g("x", "Other brand"), brand: "Dahua" }];
    const links = [{ id: "1", brand: "hikvision ", category: "colorVu", group_id: "cctv" }];
    const lookup = buildGroupLookup("Hikvision", groups, links);
    expect(lookup("ColorVu")?.id).toBe("cctv");
    expect(lookup("NVR")?.id).toBe("else");
    expect(buildGroupLookup("Uniview", groups, links)("NVR")).toBeNull();
  });
});

describe("quoteLineName", () => {
  it("puts the model first and keeps it short", () => {
    expect(quoteLineName("DS-7608NI-Q1/W", "8-ch camera input, decoding at 8-ch 1080P")).toBe("DS-7608NI-Q1/W - 8-ch camera input");
    expect(quoteLineName("M-1", "")).toBe("M-1");
    expect(quoteLineName("M-1", "x".repeat(200)).length).toBe(90);
  });
});

describe("splitDescription", () => {
  it("splits TP-Link descriptions at their labels, misspelt ones too", () => {
    expect(splitDescription("Omada 8-Port Switch PORT: 8× Gigabit Ports SEPC: Desktop Steel Case FATURE: Plug and Play")).toEqual({
      headline: "Omada 8-Port Switch",
      parts: [
        { label: "Ports", text: "8× Gigabit Ports" },
        { label: "Spec", text: "Desktop Steel Case" },
        { label: "Features", text: "Plug and Play" },
      ],
    });
  });
  it("puts each semicolon part of a Hikvision description on its own line", () => {
    expect(splitDescription("1/1.8\" Progressive Scan CMOS; H.265+/H.265; 25fps(2688×1520)")).toEqual({
      headline: "1/1.8\" Progressive Scan CMOS",
      parts: [{ label: null, text: "H.265+/H.265" }, { label: null, text: "25fps(2688×1520)" }],
    });
  });
  it("leaves a plain description whole", () => {
    expect(splitDescription("8-ch camera input, 1 SATA")).toEqual({ headline: "8-ch camera input, 1 SATA", parts: [] });
  });
});

describe("choosing sheets", () => {
  const list = parsePriceListWorkbook(book({
    colorVu: [["Model", "SDP"], ["DS-2CE10DF3T-PF", 1269.27]],
    NVR: [["Model", "SDP"], ["DS-7608NI", 4783.32]],
    Cable: [["Model", "SDP"], ["CAT6", 100]],
  }));

  it("lists each priced sheet with its rows", () => {
    expect(list.sheets.map((s) => [s.name, s.rows.length])).toEqual([["colorVu", 1], ["NVR", 1], ["Cable", 1]]);
  });

  it("leaves out unticked sheets and their categories", () => {
    const kept = keepSheets(list, new Set(["Cable"]));
    expect(kept.rows.map((r) => r.model)).toEqual(["DS-2CE10DF3T-PF", "DS-7608NI"]);
    expect(kept.categories).toEqual(["colorVu", "NVR"]);
    expect(keepSheets(list, new Set())).toBe(list);
  });

  it("starts from last upload's choice and flags new sheets", () => {
    const d = sheetDefaults(["colorVu", "NVR", "Cable", "Dashcam"], { sheets: ["colorVu", "nvr"], skipped_sheets: ["Cable"] });
    expect([...d.excluded]).toEqual(["Cable"]);
    expect([...d.isNew]).toEqual(["Dashcam"]);
  });

  it("ticks everything when there is no earlier choice", () => {
    expect(sheetDefaults(["colorVu"], null)).toEqual({ excluded: new Set(), isNew: new Set() });
    expect(sheetDefaults(["colorVu"], { sheets: [], skipped_sheets: [] }).isNew.size).toBe(0);
  });
});

describe("sortByPrice", () => {
  const rows = [
    { m: "A", p: 300 },
    { m: "B", p: null },
    { m: "C", p: 100 },
    { m: "D", p: 300 },
    { m: "E", p: 200 },
  ];
  it("sorts cheapest first, ties in their original order, no price last", () => {
    expect(sortByPrice(rows, (r) => r.p, "asc").map((r) => r.m)).toEqual(["C", "E", "A", "D", "B"]);
  });
  it("sorts dearest first with no price still last", () => {
    expect(sortByPrice(rows, (r) => r.p, "desc").map((r) => r.m)).toEqual(["A", "D", "E", "C", "B"]);
  });
});

describe("your office list (Product · SRP · BOTTOM · DP)", () => {
  it("reads products under a merged Product heading, sections, DP, per carton and No stock", () => {
    const r = parsePriceListWorkbook(book({
      "All Items": [
        ["Product", "Product", "SRP", "BOTTOM", "DP", "Quantity \r\n/ Carton"],
        ["JUNCTION BOX"],
        [null, "80x50mm junction box", "55", "50", "40", "200 pcs"],
        ["CABLES", "CABLES", "CABLES", "CABLES", "CABLES", "CABLES"],
        [null, "Cat6 Indoor 305m\r\n23 AWG", "NO STOCK", "NO STOCK", "NO STOCK", null],
      ],
    }));
    expect(r.priceColumns).toEqual(["dp", "bottom", "srp"]);
    expect(r.categories).toEqual(["JUNCTION BOX", "CABLES"]);
    expect(r.rows[0]).toMatchObject({
      model: "80x50mm junction box",
      category: "JUNCTION BOX",
      sdp: 40,
      prices: { dp: 40, bottom: 50, srp: 55 },
      specs: { packing: "200 pcs" },
    });
    expect(r.rows[1]).toMatchObject({ model: "Cat6 Indoor 305m 23 AWG", category: "CABLES", sdp: null, prices: {}, tags: ["no_stock"] });
  });

  it("lets everyone see DP, unlike TP-Link's Special DP", () => {
    expect(visiblePriceKeys(["dp", "bottom", "srp"], false)).toEqual(["dp", "bottom", "srp"]);
    expect(visiblePriceKeys(["vip", "dealer", "bottom", "srp"], false)).toEqual(["bottom", "srp"]);
  });
});

describe("Dahua's layout", () => {
  const head = ["Series", "Image", "External Model", "Resolution", "Lens", "IPxx Range", "Description", "Part Number", "Product Status", "SDP(PHP)", "MSRP(PHP)"];
  const wb = book(
    {
      "Cooper Series": [
        head,
        ["HAC Cooper 5MP Fixed Lens"],
        ["Cooper Series", "", "DH-HAC-B1A51N-U", "5MP", "2.8mm", "IP67", "5MP bullet", "1.0.01.12.27492", "Normal", 1065, 2130],
        // The other lens, with the model left blank: the same product.
        ["", "", "", "5MP", "3.6mm", "IP67", "", "1.0.01.12.27496", "Normal", 1065, 2130],
        ["Cooper Series", "", "DH-HAC-T1A51N-U", "5MP", "2.8mm", "IP67", "5MP turret", "1.0.01.12.27541", "Stop", 989, 1978],
        // A dearer lens is its own product.
        ["", "", "", "5MP", "6mm", "IP67", "", "1.0.01.12.27542", "Stop", 1099, 2198],
      ],
      "Fire Alarm System": [
        ["Product Name", "Picture", "Label Model", "Internal Model", "PN", "SDP", "SRP", "Availability", "Discription"],
        ["Conventional Fire Alarm Control Panel - 4 zones", "", "DHI-HY-C102-4", "DHI-HY-C102-4", "1.0.01.36.15982", 7010, 14020, "Normal", "> Zone Number: 4"],
      ],
    },
    // A model cell merged down over its second lens row.
    { "Cooper Series": [] },
  );
  const list = parsePriceListWorkbook(wb);
  const byModel = (m: string) => list.rows.find((r) => r.model === m);

  it("reads the External Model and the SDP, and leaves MSRP and SRP out", () => {
    expect(byModel("DH-HAC-B1A51N-U")?.sdp).toBe(1065);
    expect(list.priceColumns).toEqual([]);
  });
  it("folds a same-price lens row into its model", () => {
    expect(byModel("DH-HAC-B1A51N-U")?.specs?.lens).toBe("2.8mm / 3.6mm");
    expect(list.rows.filter((r) => r.model.startsWith("DH-HAC-B1A51N-U"))).toHaveLength(1);
  });
  it("keeps a lens with its own price as its own product", () => {
    expect(byModel("DH-HAC-T1A51N-U (6mm)")?.sdp).toBe(1099);
  });
  it("tags a stopped product EOL", () => {
    expect(byModel("DH-HAC-T1A51N-U")?.tags).toEqual(["eol"]);
    expect(byModel("DH-HAC-B1A51N-U")?.tags).toBeUndefined();
  });
  it("takes the fire alarm sheet's Label Model and its misspelt description", () => {
    const fire = byModel("DHI-HY-C102-4");
    expect(fire?.sdp).toBe(7010);
    expect(fire?.description).toBe("> Zone Number: 4");
  });
  it("folds a lens row whose model cell is merged down", () => {
    const merged = book(
      { S: [head, ["Lite", "", "DH-HAC-HFW1249XN-A-PRO", "2MP", "2.8mm", "IP67", "Full color", "", "Normal", 2009, 4018], ["", "", "", "2MP", "3.6mm", "IP67", "", "", "Normal", 2009, 4018]] },
      { S: [{ s: { r: 1, c: 2 }, e: { r: 2, c: 2 } }] },
    );
    const rows = parsePriceListWorkbook(merged).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0].specs?.lens).toBe("2.8mm / 3.6mm");
  });
});
