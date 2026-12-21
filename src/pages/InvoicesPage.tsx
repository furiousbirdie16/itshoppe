import { Fragment, useState, useMemo, useRef, useEffect, type ReactNode } from "react";
import { ExpandToggle, toggleInSet } from "@/components/ExpandToggle";
import { InvoiceLinesExpanded } from "@/components/DocumentLinesExpanded";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { getInvoices, createInvoice, deleteInvoice, getCustomers, getItems, createInvoiceItems, getInvoiceItems, confirmInvoice, revertInvoice, updateInvoice, markInvoicePaid, generateInvoiceNumber, deleteInvoiceItems, getSalesAgents, createSalesAgent, getLastSalesAgentForCustomer, reserveInvoice, shipInvoice, cancelInvoice, convertReservedToSale, getInvoiceItemFinancials, getInvoiceFinancial, getCashAccountOptions, getItemsWithStock, getItemVariations, getSerialShortfall, getInvoicesMissingSerials, type SerialShortfall, freshDocumentRow } from "@/lib/api";
import { parseQty, parsePrice, needsWholeQty, wholeQtyError } from "@/lib/line-quantity";
import { peso } from "@/lib/currency";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { cn } from "@/lib/utils";
import { Textarea } from "@/components/ui/textarea";
import { Checkbox } from "@/components/ui/checkbox";
import { StatusBadge } from "@/components/StatusBadge";
import { InvoiceMobileCard } from "@/components/InvoiceMobileCard";
import { Plus, Trash2, ArrowUp, ArrowDown, Eye, CheckCircle, DollarSign, Receipt, FileDown, Undo2, Pencil, Filter, Search, Check, ChevronsUpDown, BookmarkPlus, Truck, XCircle, ArrowRightCircle, X, ShieldAlert, UserCog, AlertTriangle } from "lucide-react";
import ExportButton from "@/components/ExportButton";
import { ItemSearch } from "@/components/ItemSearch";
import { CustomerSearchWithCreate } from "@/components/CustomerSearchWithCreate";
import { ResellerSelect } from "@/components/ResellerSelect";
import { toast } from "sonner";
import { DocumentPreview } from "@/components/DocumentPreview";
import { DiscountInput } from "@/components/DiscountInput";
import { discountColumns, discountText, loadDiscount, netPrice, parseDiscount, type DiscountMode } from "@/lib/line-discount";
import type { DocumentData } from "@/lib/pdf";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/contexts/AuthContext";
import { BulkEditDialog, type BulkField } from "@/components/BulkEditDialog";
import { DateField } from "@/components/DateField";
import { useSort } from "@/hooks/use-sort";
import { SortableHeader } from "@/components/SortableHeader";
import { format, addDays, parseISO } from "date-fns";
import { checkStoreStock } from "@/lib/stockCheck";
import { StockShortageDialog, type ShortageNotice } from "@/components/StockShortageDialog";
import { CustomerPriceHint } from "@/components/CustomerPriceHint";
import { useRepriceLine, isAutoPriced } from "@/hooks/use-line-pricing";
import type { ListPrices } from "@/lib/start-price";
import { priceSourceClass, priceSourceLabel, type PriceSource } from "@/lib/price-source";
import { isInvoiceLocked, INVOICE_LOCK_MESSAGE } from "@/lib/permissions";
import { Lock } from "lucide-react";

import { useBranch } from "@/contexts/BranchContext";
import { BranchScope } from "@/components/BranchScope";
import { moveItem } from "@/lib/reorder";
import { useDragReorder } from "@/hooks/use-drag-reorder";
import { DragHandle } from "@/components/DragHandle";
import { useLineAdder } from "@/hooks/use-line-adder";
import { InvoiceSerialsPanel } from "@/components/InvoiceSerialsPanel";
import { PaymentVarianceNote } from "@/components/PaymentVarianceNote";
import { PaymentVarianceChip } from "@/components/PaymentVarianceChip";
import { paymentReferenceUrls } from "@/lib/payment-references";
import { docNo } from "@/lib/doc-number";
import { dealerPriceOf, dp2Of, priceBand } from "@/lib/commission";
import { searchMatches } from "@/lib/search";
import { DateRangeFilter } from "@/components/DateRangeFilter";

interface LineItem {
  // Kept as typed while editing ("2." must survive a keystroke); parsed on save.
  item_id: string; item_name: string; quantity: number | string; unit_price: number | string; variation_id: string | null;
  /** A price list product's name and prices, for lines priced from a list. */
  model?: string;
  list?: ListPrices | null;
  /** Loaded from a saved document: the price stays as saved, not re-suggested. */
  savedPrice?: boolean;
  /** Where the line's price came from, shown under the line. */
  priceSource?: PriceSource;
  /** The discount box: blank, a percent, or pesos off each unit. */
  discount?: string;
  discountMode?: DiscountMode;
}

// The price each unit is sold at, after the line's discount.
const lineNet = (l: LineItem) => netPrice(parsePrice(l.unit_price), l.discount ?? "", l.discountMode ?? "pct");
const lineRow = (l: LineItem) => ({
  unit_price: lineNet(l),
  ...discountColumns(parsePrice(l.unit_price), l.discount ?? "", l.discountMode ?? "pct"),
});

const priceAsNumber = (p: number | null): number | "" => p ?? "";

export default function InvoicesPage() {
  const queryClient = useQueryClient();
  const { role } = useAuth();
  const isAdmin = role === "admin";
  const { activeBranchId, activeBranch, branches } = useBranch();
  const [createOpen, setCreateOpen] = useState(false);
  const [editId, setEditId] = useState<string | null>(null);
  const [viewInv, setViewInv] = useState<string | null>(null);
  const [previewData, setPreviewData] = useState<DocumentData | null>(null);
  const [previewOpen, setPreviewOpen] = useState(false);
  // The invoice date starts as today — read when the form opens, not when the
  // page loaded, so a tab left open overnight does not date tomorrow's sales
  // yesterday.
  const today = () => format(new Date(), "yyyy-MM-dd");
  const [form, setForm] = useState({ customer_id: "", invoice_date: today(), notes: "", due_date: "", sales_agent: "", payment_terms: "", branch_id: "", reseller_id: null as string | null });
  /** The reseller the invoice had when opened for editing, to know whether to write the field. */
  const originalResellerId = useRef<string | null>(null);
  const [agentAutoFilled, setAgentAutoFilled] = useState(false);
  const handleCustomerChange = async (v: string) => {
    // The sale goes through whoever the customer came through, unless staff
    // clear it — a reseller's customer can still walk in and buy direct.
    const reseller = (customers as any[]).find((c) => c.id === v)?.reseller_id ?? null;
    setForm((f) => ({ ...f, customer_id: v, reseller_id: reseller }));
    // Prices filled in for the old customer follow the new one; typed and saved prices stay.
    lines.forEach((l, idx) => { if (isAutoPriced(l)) repriceLine(idx, l, v); });
    setAgentAutoFilled(false);
    if (!v || editId) return;
    try {
      const agent = await getLastSalesAgentForCustomer(v);
      if (agent) {
        setForm((f) => (f.sales_agent ? f : { ...f, sales_agent: agent }));
        setAgentAutoFilled(true);
      }
    } catch {/* ignore */}
  };
  const [lines, setLines] = useState<LineItem[]>([{ item_id: "", item_name: "", quantity: "", unit_price: "", variation_id: null }]);
  const dragLines = useDragReorder((from, to) => setLines((l) => moveItem(l, from, to)));
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  /** Rows opened to show their items. */
  const [expandedIds, setExpandedIds] = useState<Set<string>>(new Set());

  // Filters
  const [filterDateFrom, setFilterDateFrom] = useState("");
  const [filterDateTo, setFilterDateTo] = useState("");
  const [filterCustomer, setFilterCustomer] = useState("all");
  const [filterAgent, setFilterAgent] = useState("all");
  /** "all", "direct", "via" (any reseller), or one reseller's id. */
  const [filterSource, setFilterSource] = useState("all");
  const [filterStatus, setFilterStatus] = useState("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [showFilters, setShowFilters] = useState(false);

  const { data: invoices = [] } = useQuery({ queryKey: ["invoices", activeBranchId], queryFn: () => getInvoices(activeBranchId) });
  const { data: customers = [] } = useQuery({ queryKey: ["customers"], queryFn: getCustomers });
  const resellers = useMemo(
    () => (customers as any[])
      .filter((c) => c.classification === "reseller")
      .map((c) => ({ id: c.id as string, name: c.name as string }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    [customers],
  );
  const customerNameById = useMemo(
    () => new Map((customers as any[]).map((c) => [c.id as string, c.name as string])),
    [customers],
  );
  // Stock shown in the picker must come from item_branch_stock, not items.quantity.
  // The branch this invoice belongs to. Normally the page's active branch; when
  // that is "All branches" the form asks, so a half-typed invoice is never lost
  // to a toolbar the user forgot to set first.
  const invoiceBranchId = form.branch_id || activeBranchId;
  // Stock in the item picker follows the invoice's branch, not the toolbar, or
  // the quantities offered would be some other branch's.
  const { data: items = [] } = useQuery({ queryKey: ["items-with-stock", invoiceBranchId], queryFn: () => getItemsWithStock(invoiceBranchId) });
  // Names-only list, so staff (who cannot read bank accounts) still get them as
  // payment options.
  const { data: cashAccounts = [] } = useQuery({ queryKey: ["cash-account-options"], queryFn: getCashAccountOptions });
  // Shared with the item picker's own query, so this costs no extra read. Only
  // for the below-DP warning on a variation's line.
  const { data: allVariations = [] } = useQuery({ queryKey: ["item_variations"], queryFn: () => getItemVariations(), staleTime: 30_000 });
  // Fills in a line's price: the customer's previous price, else the price list, else the standard price.
  const repriceLine = useRepriceLine<LineItem>({
    setLines, customerId: form.customer_id, customers, items, variations: allVariations, toField: priceAsNumber,
  });
  // Payment options come from the Cash and Bank pages so the three stay in step.
  const cashPaymentOptions = cashAccounts.filter((a) => a.account_type === "petty_cash");
  const bankPaymentOptions = cashAccounts.filter((a) => a.account_type === "bank");
  const { data: invItems = [] } = useQuery({ queryKey: ["invoice_items", viewInv], queryFn: () => getInvoiceItems(viewInv!), enabled: !!viewInv });
  const { data: invItemFinancials = [] } = useQuery({
    queryKey: ["invoice_item_financials", viewInv],
    queryFn: () => getInvoiceItemFinancials(viewInv!),
    enabled: !!viewInv && isAdmin,
  });
  const { data: invFinancial = null } = useQuery({
    queryKey: ["invoice_financial", viewInv],
    queryFn: () => getInvoiceFinancial(viewInv!),
    enabled: !!viewInv && isAdmin,
  });
  const finByItem = useMemo(() => {
    const m = new Map<string, typeof invItemFinancials[number]>();
    for (const f of invItemFinancials) m.set(`${f.item_id}::${f.variation_id || ""}`, f);
    return m;
  }, [invItemFinancials]);
  // A hand-typed line has no item_id to key on, so cost rows also point at the
  // invoice line itself. Older rows may not carry it yet, hence the fallback.
  const finByLine = useMemo(() => {
    const m = new Map<string, typeof invItemFinancials[number]>();
    for (const f of invItemFinancials) {
      const lineId = (f as any).invoice_item_id;
      if (lineId) m.set(lineId, f);
    }
    return m;
  }, [invItemFinancials]);
  const { data: salesAgents = [] } = useQuery({ queryKey: ["sales_agents"], queryFn: getSalesAgents });
  const [newAgentName, setNewAgentName] = useState("");
  const [addingAgent, setAddingAgent] = useState(false);

  const addAgentMut = useMutation({
    mutationFn: (name: string) => createSalesAgent(name),
    onSuccess: (data: any) => {
      queryClient.invalidateQueries({ queryKey: ["sales_agents"] });
      setForm(f => ({ ...f, sales_agent: data.name }));
      setNewAgentName("");
      setAddingAgent(false);
      toast.success("Sales agent added");
    },
    onError: (e: any) => toast.error(e.message),
  });

  // Base set with date + search applied; per-filter "available options" further
  // restrict by the OTHER active filters so each dropdown only lists values
  // that would actually return results.
  const dateSearchFiltered = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return invoices.filter((inv: any) => {
      if (filterDateFrom && (inv.invoice_date || "") < filterDateFrom) return false;
      if (filterDateTo && (inv.invoice_date || "") > filterDateTo) return false;
      if (q) {
        const hay = [inv.invoice_number, docNo(inv.invoice_number), inv.customers?.name, inv.sales_agent, inv.notes, inv.reseller_id ? customerNameById.get(inv.reseller_id) : ""]
          .map((x: any) => String(x || "").toLowerCase()).join(" ");
        if (!searchMatches(q, hay)) return false;
      }
      return true;
    });
  }, [invoices, filterDateFrom, filterDateTo, searchQuery, customerNameById]);

  const filteredWithoutCustomer = useMemo(() => dateSearchFiltered.filter((inv: any) => {
    if (filterAgent !== "all" && (inv.sales_agent || "") !== filterAgent) return false;
    if (filterStatus !== "all" && inv.status !== filterStatus) return false;
    if (filterSource === "direct" && inv.reseller_id) return false;
    if (filterSource === "via" && !inv.reseller_id) return false;
    if (!["all", "direct", "via"].includes(filterSource) && inv.reseller_id !== filterSource) return false;
    return true;
  }), [dateSearchFiltered, filterAgent, filterStatus, filterSource]);

  const availableCustomers = useMemo(() => {
    const ids = new Set<string>();
    for (const inv of filteredWithoutCustomer) if (inv.customer_id) ids.add(inv.customer_id);
    return customers.filter(c => ids.has(c.id));
  }, [filteredWithoutCustomer, customers]);

  const availableAgents = useMemo(() => {
    const names = new Set<string>();
    for (const inv of dateSearchFiltered) {
      if (filterCustomer !== "all" && inv.customer_id !== filterCustomer) continue;
      if (filterStatus !== "all" && inv.status !== filterStatus) continue;
      if (inv.sales_agent) names.add(inv.sales_agent);
    }
    return salesAgents.filter((a: any) => names.has(a.name));
  }, [dateSearchFiltered, salesAgents, filterCustomer, filterStatus]);

  const availableStatuses = useMemo(() => {
    const set = new Set<string>();
    for (const inv of dateSearchFiltered) {
      if (filterCustomer !== "all" && inv.customer_id !== filterCustomer) continue;
      if (filterAgent !== "all" && (inv.sales_agent || "") !== filterAgent) continue;
      if (inv.status) set.add(inv.status);
    }
    return set;
  }, [dateSearchFiltered, filterCustomer, filterAgent]);

  const filtered = useMemo(() => {
    if (filterCustomer === "all") return filteredWithoutCustomer;
    return filteredWithoutCustomer.filter((inv: any) => inv.customer_id === filterCustomer);
  }, [filteredWithoutCustomer, filterCustomer]);

  const [customerFilterOpen, setCustomerFilterOpen] = useState(false);

  // Quick filter buckets for the new Reserved workflow.
  // - reserved: order placed, stock allocated, not paid, not shipped
  // - not_shipped: legacy draft (no stock deduction yet)
  // - awaiting_payment: shipped/confirmed but not yet paid (red)
  // - awaiting_shipment: paid but not yet shipped/picked up (blue)
  // - completed: paid AND shipped
  // - cancelled: cancelled — excluded from sales reporting
  const { data: missingSerials = {} } = useQuery({
    queryKey: ["invoices-missing-serials"],
    queryFn: getInvoicesMissingSerials,
  });

  // Narrows the list to invoices that went out short of serials. Without it the
  // count under the title is a number you cannot act on: 7 of 1193 is not
  // something anyone is going to find by scrolling.
  const [serialsOnly, setSerialsOnly] = useState(false);

  const [quickFilter, setQuickFilter] = useState<
    "all" | "reserved" | "not_shipped" | "awaiting_payment" | "awaiting_shipment" | "completed" | "cancelled"
  >("all");
  const statusBuckets: Record<string, typeof quickFilter> = {
    draft: "not_shipped",
    reserved: "reserved",
    confirmed: "awaiting_payment", // legacy: shipped, not paid
    shipped: "awaiting_payment",
    unpaid: "awaiting_payment",
    paid: "awaiting_shipment", // paid, pending shipment/pickup
    completed: "completed",
    cancelled: "cancelled",
  };
  const quickFiltered = useMemo(() => {
    let rows = quickFilter === "all" ? filtered : filtered.filter((inv: any) => statusBuckets[inv.status] === quickFilter);
    if (serialsOnly) rows = rows.filter((inv: { id: string }) => !!missingSerials[inv.id]);
    return rows;
  }, [filtered, quickFilter, serialsOnly, missingSerials]);
  const bucketCounts = useMemo(() => {
    const c = { reserved: 0, not_shipped: 0, awaiting_payment: 0, awaiting_shipment: 0, completed: 0, cancelled: 0 } as Record<string, number>;
    for (const inv of filtered as any[]) {
      const b = statusBuckets[inv.status];
      if (b && b !== "all") c[b]++;
    }
    return c;
  }, [filtered]);

  const { sort, toggle, sorted: sortedAll } = useSort<any>(quickFiltered, {
    invoice_number: (r) => r.invoice_number,
    customer: (r) => r.customers?.name || "",
    sales_agent: (r) => r.sales_agent || "",
    invoice_date: (r) => r.invoice_date,
    status: (r) => r.status,
    total_amount: (r) => Number(r.total_amount),
  });

  // Only a page of rows is rendered at a time.
  //
  // Every invoice used to render at once, twice over — cards for phones and a
  // table for wider screens. Past a thousand invoices that is thousands of rows
  // kept alive, and because the new-invoice form holds its state on this page,
  // every keystroke in it re-rendered all of them. Typing lagged badly.
  const PAGE = 50;
  const [visibleCount, setVisibleCount] = useState(PAGE);
  // Back to the first page whenever the list being looked at changes; staying
  // on page four of a search you just replaced would be disorienting.
  useEffect(() => {
    setVisibleCount(PAGE);
  }, [searchQuery, filterCustomer, filterAgent, filterStatus, filterSource, filterDateFrom, filterDateTo, quickFilter, activeBranchId]);
  const sortedInvoices = useMemo(() => sortedAll.slice(0, visibleCount), [sortedAll, visibleCount]);
  const hiddenCount = sortedAll.length - sortedInvoices.length;


  const toggleAll = () => {
    if (selectedIds.size === quickFiltered.length) setSelectedIds(new Set());
    else setSelectedIds(new Set(quickFiltered.map((i: any) => i.id)));
  };
  const toggleOne = (id: string) => {
    const next = new Set(selectedIds);
    if (next.has(id)) next.delete(id); else next.add(id);
    setSelectedIds(next);
  };

  // Any selected invoice locked? Disables bulk edit / delete to enforce locking rules.
  const anySelectedLocked = useMemo(() => {
    return Array.from(selectedIds).some((id) => {
      const inv: any = invoices.find((i: any) => i.id === id);
      return inv && isInvoiceLocked(inv.status) && !isAdmin;
    });
  }, [selectedIds, invoices]);

  const bulkDeleteMut = useMutation({
    mutationFn: async () => { for (const id of selectedIds) await deleteInvoice(id); },
    onSuccess: () => { queryClient.invalidateQueries({ queryKey: ["invoices"] }); setSelectedIds(new Set()); toast.success(`Deleted ${selectedIds.size} invoices`); },
  });

  type BulkAction = "reserve" | "pay" | "ship" | "complete" | "cancel";
  // Reassigning who a sale belongs to. Not a status change and not a line-item
  // edit, so it is allowed on locked invoices too — correcting an attribution
  // after the fact is exactly when this is needed.
  const [bulkAgentOpen, setBulkAgentOpen] = useState(false);
  const [bulkAgentName, setBulkAgentName] = useState("");

  const [bulkAddingAgent, setBulkAddingAgent] = useState(false);
  const [bulkNewAgentName, setBulkNewAgentName] = useState("");

  // Separate from the invoice form's adder: that one fills the form being
  // edited, which is not what is being done here.
  const bulkAddAgentMut = useMutation({
    mutationFn: (name: string) => createSalesAgent(name),
    onSuccess: (data: any) => {
      queryClient.invalidateQueries({ queryKey: ["sales_agents"] });
      setBulkAgentName(data.name);
      setBulkNewAgentName("");
      setBulkAddingAgent(false);
      toast.success("Sales agent added");
    },
    onError: (e: any) => toast.error(e.message),
  });

  const bulkAgentMut = useMutation({
    mutationFn: async (name: string) => {
      for (const id of selectedIds) {
        await updateInvoice(id, { sales_agent: name } as any);
      }
      return selectedIds.size;
    },
    onSuccess: (count, name) => {
      queryClient.invalidateQueries({ queryKey: ["invoices"] });
      setBulkAgentOpen(false);
      setBulkAgentName("");
      setSelectedIds(new Set());
      toast.success(`${count} invoice${count === 1 ? "" : "s"} moved to ${name}`);
    },
    onError: (e: any) => toast.error(e.message || "Could not change the sales agent"),
  });

  const bulkStatusMut = useMutation({
    mutationFn: async (action: BulkAction) => {
      const ids = Array.from(selectedIds);
      let ok = 0, skip = 0, fail = 0;
      const errors: string[] = [];
      for (const id of ids) {
        const inv: any = invoices.find((i: any) => i.id === id);
        if (!inv) { fail++; continue; }
        const s: string = inv.status;
        try {
          // A draft takes its stock when it moves on: the same block as one at a time.
          if (s === "draft" && (action === "reserve" || action === "pay" || action === "ship")) {
            const lineItems = await getInvoiceItems(id);
            const short = await checkStoreStock(
              lineItems.map((li: any) => ({ item_id: li.item_id, variation_id: li.variation_id || null, quantity: li.quantity })),
              inv.branch_id ?? activeBranchId ?? null,
              { includeWarehouse: false },
            );
            if (short.length > 0) {
              fail++;
              errors.push(`${docNo(inv.invoice_number)}: not enough stock — ${short.map((x) => `${x.name} lacking ${Number(x.shortBy.toFixed(3))} ${x.unit}`).join(", ")}`);
              continue;
            }
          }
          if (action === "reserve") {
            if (s === "cancelled" || s === "completed" || s === "reserved") { skip++; continue; }
            await reserveInvoice(id); ok++;
          } else if (action === "pay") {
            if (s === "cancelled" || s === "completed" || s === "paid") { skip++; continue; }
            // The method comes from the same picker the single-invoice dialog
            // uses. It used to be hardcoded to Cash, so a batch settled by bank
            // transfer landed in petty cash and was stamped "Cash" on every
            // invoice, with nothing on screen to say so.
            const res = await markInvoicePaid(id, { payment_method: bulkPayMethod, payment_reference: null, payment_reference_url: null });
            if (res?.ledgerWarning) errors.push(`${docNo(inv.invoice_number)}: ${res.ledgerWarning}`);
            ok++;
          } else if (action === "ship") {
            if (s === "cancelled" || s === "completed" || s === "shipped" || s === "confirmed") { skip++; continue; }
            await shipInvoice(id); ok++;
          } else if (action === "complete") {
            // Allowed only when Paid AND Shipped. Single-status model:
            // 'completed' -> skip; 'paid' -> ship (auto-completes); 'shipped'/'confirmed' -> needs payment.
            if (s === "completed") { skip++; continue; }
            if (s === "paid") { await shipInvoice(id); ok++; }
            else { fail++; errors.push(`${docNo(inv.invoice_number)}: needs both Paid and Shipped`); }
          } else if (action === "cancel") {
            if (s === "cancelled") { skip++; continue; }
            await cancelInvoice(id); ok++;
          }
        } catch (e: any) {
          fail++;
          errors.push(`${docNo(inv.invoice_number)}: ${e?.message || "failed"}`);
          console.error("Bulk action failed", action, id, e);
        }
      }
      return { ok, skip, fail, action, errors };
    },
    onSuccess: ({ ok, skip, fail, action, errors }) => {
      queryClient.invalidateQueries({ queryKey: ["invoices"] });
      queryClient.invalidateQueries({ queryKey: ["items"] });
      queryClient.invalidateQueries({ queryKey: ["dashboard"] });
      setSelectedIds(new Set());
      const label: Record<BulkAction, string> = {
        reserve: "Reserve", pay: "Mark Paid", ship: "Mark Shipped", complete: "Mark Completed", cancel: "Cancel",
      };
      const parts: string[] = [];
      if (ok) parts.push(`${ok} updated`);
      if (skip) parts.push(`${skip} skipped`);
      if (fail) parts.push(`${fail} failed`);
      const msg = `${label[action]}: ${parts.join(", ") || "no changes"}`;
      const desc = errors.slice(0, 3).join("\n") || undefined;
      if (fail > 0 && ok === 0) toast.error(msg, { description: desc });
      else if (fail > 0) toast.warning(msg, { description: desc });
      else toast.success(msg);
    },
  });

  const selectionStatusCounts = useMemo(() => {
    const c: Record<string, number> = {};
    for (const id of selectedIds) {
      const inv: any = invoices.find((i: any) => i.id === id);
      if (!inv) continue;
      c[inv.status] = (c[inv.status] || 0) + 1;
    }
    return c;
  }, [selectedIds, invoices]);

  const openPreview = async (listed: any) => {
    // Read the saved copy: the list may still hold the one from before an edit.
    const inv = await freshDocumentRow("invoices", listed);
    const lineItems = await getInvoiceItems(inv.id);
    // A row that arrived without its join still knows its customer id, and the
    // customer list is already loaded — so the name never has to be missing.
    const customer = inv.customers || customers.find((c: any) => c.id === inv.customer_id);
    setPreviewData({
      type: "invoice",
      number: docNo(inv.invoice_number),
      date: inv.invoice_date,
      status: inv.status,
      notes: inv.notes,
      recipientLabel: "Customer",
      recipientName: customer?.name || "—",
      recipientContact: customer?.contact_person,
      recipientEmail: customer?.email,
      recipientPhone: customer?.phone,
      recipientAddress: customer?.address,
      extraFields: [
        ...(inv.due_date ? [{ label: "Due Date", value: inv.due_date }] : []),
        ...(inv.sales_agent ? [{ label: "Sales Agent", value: inv.sales_agent }] : []),
      ],
      items: lineItems.map((li: any) => {
        const up = Number(li.unit_price);
        const hasPrice = li.unit_price != null && up > 0;
        const { price } = loadDiscount(li);
        return {
          name: li.item_variations?.name || li.item_name || li.items?.name || "—",
          sku: li.item_variations?.sku || li.items?.sku,
          quantity: li.quantity,
          unitPrice: hasPrice || li.discount ? price : null,
          discount: li.discount || undefined,
          total: hasPrice ? li.quantity * up : null,
        };
      }),
      totalAmount: Number(inv.total_amount),
    });
    setPreviewOpen(true);
  };

  const openEdit = async (inv: any) => {
    // An admin edits through the lock; the database allows it for them too.
    // Warned rather than stopped, because a settled invoice is not a casual
    // thing to change.
    if (isInvoiceLocked(inv.status) && !isAdmin) {
      toast.error(INVOICE_LOCK_MESSAGE);
      return;
    }
    if (isInvoiceLocked(inv.status)) {
      toast.warning("This invoice is settled. Edits here will not restate a payment already posted to an account.");
    }
    const lineItems = await getInvoiceItems(inv.id);
    setForm({
      customer_id: inv.customer_id || "",
      invoice_date: inv.invoice_date || today(),
      notes: inv.notes || "",
      due_date: inv.due_date || "",
      sales_agent: inv.sales_agent || "",
      payment_terms: "",
      branch_id: (inv as any).branch_id || "",
      reseller_id: (inv as any).reseller_id ?? null,
    });
    originalResellerId.current = (inv as any).reseller_id ?? null;
    setLines(
      lineItems.length > 0
        ? lineItems.map((li: any) => ({
            item_id: li.item_id || "",
            item_name: li.item_name || li.items?.name || "",
            quantity: li.quantity,
            ...(() => {
              const d = loadDiscount(li);
              return {
                unit_price: d.price > 0 ? d.price : "" as const,
                savedPrice: d.price > 0,
                priceSource: d.price > 0 ? ("saved" as const) : undefined,
                discount: d.value,
                discountMode: d.mode,
              };
            })(),
            variation_id: li.variation_id || null,
          }))
        : [{ item_id: "", item_name: "", quantity: "", unit_price: "", variation_id: null }]
    );
    setEditId(inv.id);
    setCreateOpen(true);
  };

  const validateLines = () => {
    const saved = lines.filter(l => l.item_id || l.item_name);
    if (saved.length === 0) throw new Error("Add at least one item");
    for (const l of saved) {
      const name = l.item_name || "Item";
      const q = parseQty(l.quantity);
      if (q <= 0) throw new Error(`"${name}" must have a quantity greater than 0`);
      const whole = wholeQtyError(name, q, needsWholeQty(l, allVariations as any[]));
      if (whole) throw new Error(whole);
      const disc = parseDiscount(l.discount ?? "", l.discountMode ?? "pct", parsePrice(l.unit_price));
      if (disc.error) throw new Error(`"${name}": ${disc.error}`);
    }
    return saved;
  };

  const hasMissingPrice = lines.some(l => (l.item_id || l.item_name) && (l.unit_price === "" || Number(l.unit_price) <= 0));

  const createMut = useMutation({
    mutationFn: async () => {
      const saved = validateLines();
      const total = Math.round(saved.reduce((s, l) => s + parseQty(l.quantity) * lineNet(l), 0) * 100) / 100;
      if (!invoiceBranchId) throw new Error("Pick which branch this invoice is for.");
      const inv = await createInvoice({ invoice_number: await generateInvoiceNumber(), customer_id: form.customer_id || null, invoice_date: form.invoice_date || today(), notes: form.notes, due_date: form.due_date || null, total_amount: total, sales_agent: form.sales_agent, branch_id: invoiceBranchId, ...(form.reseller_id ? { reseller_id: form.reseller_id } : {}) } as any);
      await createInvoiceItems(saved.map(l => ({ invoice_id: inv.id, item_id: l.item_id || null, item_name: l.item_name || null, quantity: parseQty(l.quantity), ...lineRow(l), variation_id: l.variation_id || null })));
      return inv;
    },
    onSuccess: (inv: any) => {
      queryClient.invalidateQueries({ queryKey: ["invoices"] });
      // A reseller picked here is copied onto the customer by the database.
      queryClient.invalidateQueries({ queryKey: ["customers"] });
      // "invoices" does not cover "invoice_items" — a separate key, so the view
      // dialog was reading whatever happened to be cached for this id.
      queryClient.invalidateQueries({ queryKey: ["invoice_items"] });
      queryClient.invalidateQueries({ queryKey: ["invoices-missing-serials"] });
      setCreateOpen(false);
      toast.success("Invoice created");
      resetForm();
      if (inv) openPreview(inv);
    },
    onError: (e: any) => toast.error(e.message),
  });

  const editMut = useMutation({
    mutationFn: async () => {
      if (!editId) return;
      const saved = validateLines();
      const total = Math.round(saved.reduce((s, l) => s + parseQty(l.quantity) * lineNet(l), 0) * 100) / 100;
      await updateInvoice(editId, {
        customer_id: form.customer_id || null, invoice_date: form.invoice_date || today(), notes: form.notes, due_date: form.due_date || null, total_amount: total, sales_agent: form.sales_agent,
        // Only written when there is or was one, so invoices still save on a
        // database without the column.
        ...(form.reseller_id || originalResellerId.current ? { reseller_id: form.reseller_id } : {}),
      } as any);
      await deleteInvoiceItems(editId);
      await createInvoiceItems(saved.map(l => ({ invoice_id: editId, item_id: l.item_id || null, item_name: l.item_name || null, quantity: parseQty(l.quantity), ...lineRow(l), variation_id: l.variation_id || null })));
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["invoices"] });
      queryClient.invalidateQueries({ queryKey: ["customers"] });
      // Editing deletes and rewrites every line, so any cached copy is stale.
      queryClient.invalidateQueries({ queryKey: ["invoice_items"] });
      queryClient.invalidateQueries({ queryKey: ["invoices-missing-serials"] });
      setCreateOpen(false);
      setEditId(null);
      toast.success("Invoice updated");
      resetForm();
    },
    onError: (e: any) => toast.error(e.message),
  });

  const deleteMut = useMutation({
    mutationFn: deleteInvoice,
    onSuccess: () => { queryClient.invalidateQueries({ queryKey: ["invoices"] }); toast.success("Deleted"); },
  });

  /**
   * Invoices with a status change still saving. Their other status buttons
   * are disabled until it lands: marking paid and then, while that was still
   * loading, marking shipped used to deduct the stock twice.
   */
  const [busyInvoices, setBusyInvoices] = useState<Set<string>>(() => new Set());
  const markBusy = (id: string) => setBusyInvoices((prev) => new Set(prev).add(id));
  const clearBusy = (id: string) => setBusyInvoices((prev) => {
    const next = new Set(prev);
    next.delete(id);
    return next;
  });
  /** onMutate/onSettled for a mutation whose variables are the invoice id. */
  const busyById = {
    onMutate: (id: string) => markBusy(id),
    onSettled: (_d: unknown, _e: unknown, id: string) => clearBusy(id),
  };

  const confirmMut = useMutation({
    ...busyById,
    mutationFn: confirmInvoice,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["invoices"] });
      queryClient.invalidateQueries({ queryKey: ["items"] });
      queryClient.invalidateQueries({ queryKey: ["dashboard"] });
      toast.success("Invoice confirmed — stock deducted");
    },
    onError: (e: any) => toast.error(e.message),
  });

  const markPaidMut = useMutation({
    mutationFn: ({ id, payment_method, payment_reference, payment_reference_url, amount_received, variance_note }: { id: string; payment_method: string; payment_reference?: string; payment_reference_url?: string; amount_received?: number | null; variance_note?: string | null }) =>
      markInvoicePaid(id, { payment_method, payment_reference: payment_reference || null, payment_reference_url: payment_reference_url || null, amount_received: amount_received ?? null, variance_note: variance_note ?? null }),
    onMutate: (vars) => markBusy(vars.id),
    onSettled: (_d, _e, vars) => clearBusy(vars.id),
    onSuccess: (res, vars) => {
      queryClient.invalidateQueries({ queryKey: ["invoices"] });
      queryClient.invalidateQueries({ queryKey: ["items"] });
      queryClient.invalidateQueries({ queryKey: ["dashboard"] });
      queryClient.invalidateQueries({ queryKey: ["cash-transactions"] });
      // The invoice is paid either way, but a payment that did not reach the
      // account has to be said out loud rather than left in the console.
      if (res?.ledgerWarning) {
        toast.warning(`Marked as paid, but the payment was not recorded in the account: ${res.ledgerWarning}`);
      } else {
        toast.success("Marked as paid — stock deducted if not already");
      }
      void checkSerials(vars.id);
    },
    onError: (e: any) => toast.error(e.message),
  });

  const [payDialog, setPayDialog] = useState<{ id: string; afterShip?: boolean } | null>(null);
  const [payMethod, setPayMethod] = useState("Cash");
  // Bulk settling asks for the account too — the same question the single
  // invoice dialog asks, rather than assuming Cash on the customer's behalf.
  const [bulkPayOpen, setBulkPayOpen] = useState(false);
  const [bulkPayMethod, setBulkPayMethod] = useState("Cash");
  const [payReference, setPayReference] = useState("");
  // What actually arrived. Prefilled with the invoice total, since most orders
  // carry no markup; changed only when a staff member quoted above the store
  // price and the customer paid that into the account.
  const [payReceived, setPayReceived] = useState("");
  /** What a difference between the invoice and the money was for. */
  const [payVarianceNote, setPayVarianceNote] = useState("");
  const payInvoiceTotal = payDialog
    ? Number((invoices as any[]).find((i) => i.id === payDialog.id)?.total_amount || 0)
    : 0;
  // Reported after the fact, never before: the sale has already gone through by
  // the time this appears. Warning, not a gate.
  const [serialWarning, setSerialWarning] = useState<{ id: string; lines: SerialShortfall[] } | null>(null);
  const [payRefFiles, setPayRefFiles] = useState<File[]>([]);
  const [payUploading, setPayUploading] = useState(false);

  // Built once per selection rather than in the render body: an object URL made
  // while rendering is remade on every keystroke in the dialog and never freed.
  const payRefPreviews = useMemo(() => payRefFiles.map((f) => URL.createObjectURL(f)), [payRefFiles]);
  useEffect(() => () => { payRefPreviews.forEach((u) => URL.revokeObjectURL(u)); }, [payRefPreviews]);

  // Cash payments need no reference number or slip; everything else does.
  const isCashMethod = (method: string) =>
    method === "Cash" || cashPaymentOptions.some((a) => a.name === method);

  const openPayDialog = (id: string) => {
    // The agent's own petty cash first: their cash sales go to the drawer they
    // answer for, not whichever petty cash happens to be listed first.
    const agentName = ((invoices as any[]).find((i) => i.id === id)?.sales_agent || "").trim().toLowerCase();
    const agentCash = agentName
      ? (salesAgents as any[]).find((a) => (a.name || "").trim().toLowerCase() === agentName)?.petty_cash_account_id
      : null;
    const own = agentCash ? cashPaymentOptions.find((a) => a.id === agentCash) : null;
    setPayMethod(own?.name || cashPaymentOptions[0]?.name || "Cash");
    setPayReference("");
    setPayRefFiles([]);
    const total = Number((invoices as any[]).find((i) => i.id === id)?.total_amount || 0);
    setPayReceived(total ? String(total) : "");
    setPayVarianceNote("");
    setPayDialog({ id });
  };

  const handlePayPaste = (e: React.ClipboardEvent) => {
    const pasted = Array.from(e.clipboardData.items)
      .filter((i) => i.type.startsWith("image/"))
      .map((i) => i.getAsFile())
      .filter((f): f is File => !!f);
    // Appended, not replaced: a second paste is a second screenshot, which is
    // the whole point of paying against several transfer slips.
    if (pasted.length) setPayRefFiles((prev) => [...prev, ...pasted]);
  };

  const submitPayment = async () => {
    if (!payDialog) return;
    const received = parseFloat(payReceived);
    if (payReceived.trim() && (!Number.isFinite(received) || received < 0)) {
      toast.error("Enter a valid amount received");
      return;
    }
    if (!isCashMethod(payMethod) && !payReference.trim() && !payRefFiles.length) {
      toast.error("Please provide a reference number or image");
      return;
    }
    let url = "";
    if (payRefFiles.length) {
      try {
        setPayUploading(true);
        const uploaded: string[] = [];
        for (const [i, file] of payRefFiles.entries()) {
          const ext = file.name.split(".").pop() || "png";
          // Index as well as timestamp: a loop this tight hands several files
          // the same millisecond, and upsert would overwrite the earlier ones.
          const path = `${payDialog.id}/${Date.now()}-${i}.${ext}`;
          const { error } = await supabase.storage.from("payment-references").upload(path, file, { upsert: true });
          if (error) throw error;
          uploaded.push(supabase.storage.from("payment-references").getPublicUrl(path).data.publicUrl);
        }
        url = uploaded.join("\n");
      } catch (e: any) {
        toast.error("Image upload failed: " + e.message);
        setPayUploading(false);
        return;
      }
      setPayUploading(false);
    }
    // Stored only when it differs from the total. An untouched box means "the
    // total arrived", which is what NULL already says — so ordinary invoices
    // stay exactly as they were.
    const differs = payReceived.trim() !== "" && Math.abs(received - payInvoiceTotal) > 0.005;
    markPaidMut.mutate({
      id: payDialog.id,
      payment_method: payMethod,
      payment_reference: payReference,
      payment_reference_url: url,
      amount_received: differs ? received : null,
      variance_note: differs ? payVarianceNote : null,
    });
    setPayDialog(null);
  };

  /**
   * Fires once, after whichever of paid or shipped happened first. Staff are
   * told what was not scanned; nothing is undone and nothing is blocked.
   */
  const checkSerials = async (invoiceId: string) => {
    try {
      const lines = await getSerialShortfall(invoiceId);
      queryClient.invalidateQueries({ queryKey: ["invoices-missing-serials"] });
      if (lines.length) setSerialWarning({ id: invoiceId, lines });
    } catch {
      // A failed check must never look like a failed sale.
    }
  };

  const revertMut = useMutation({
    ...busyById,
    mutationFn: revertInvoice,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["invoices"] });
      queryClient.invalidateQueries({ queryKey: ["items"] });
      queryClient.invalidateQueries({ queryKey: ["dashboard"] });
      queryClient.invalidateQueries({ queryKey: ["cash-transactions"] });
      toast.success("Invoice reverted to draft — stock restored");
    },
    onError: (e: any) => toast.error(e.message),
  });

  const reserveMut = useMutation({
    ...busyById,
    mutationFn: reserveInvoice,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["invoices"] });
      queryClient.invalidateQueries({ queryKey: ["items"] });
      queryClient.invalidateQueries({ queryKey: ["dashboard"] });
      toast.success("Order reserved — stock allocated");
    },
    onError: (e: any) => toast.error(e.message),
  });

  const shipMut = useMutation({
    ...busyById,
    mutationFn: shipInvoice,
    onSuccess: (_d, invoiceId) => {
      queryClient.invalidateQueries({ queryKey: ["invoices"] });
      queryClient.invalidateQueries({ queryKey: ["items"] });
      queryClient.invalidateQueries({ queryKey: ["dashboard"] });
      toast.success("Marked as shipped");
      void checkSerials(invoiceId as string);
    },
    onError: (e: any) => toast.error(e.message),
  });

  const cancelMut = useMutation({
    ...busyById,
    mutationFn: cancelInvoice,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["invoices"] });
      queryClient.invalidateQueries({ queryKey: ["items"] });
      queryClient.invalidateQueries({ queryKey: ["dashboard"] });
      queryClient.invalidateQueries({ queryKey: ["cash-transactions"] });
      toast.success("Order cancelled — reserved stock returned");
    },
    onError: (e: any) => toast.error(e.message),
  });

  const convertMut = useMutation({
    ...busyById,
    mutationFn: convertReservedToSale,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["invoices"] });
      toast.success("Converted to open sales order — stock allocation preserved");
    },
    onError: (e: any) => toast.error(e.message),
  });


  const resetForm = () => { originalResellerId.current = null; setForm({ customer_id: "", invoice_date: today(), notes: "", due_date: "", sales_agent: "", payment_terms: "", branch_id: "", reseller_id: null }); setLines([{ item_id: "", item_name: "", quantity: "", unit_price: "", variation_id: null }]); setEditId(null); setAgentAutoFilled(false); };
  const handleClose = () => { setCreateOpen(false); setEditId(null); resetForm(); };
  const addLine = () => setLines([...lines, { item_id: "", item_name: "", quantity: "", unit_price: "", variation_id: null }]);
  const lineAdder = useLineAdder(addLine);
  const updateLine = (idx: number, field: string, value: any) => {
    const newLines = [...lines];
    (newLines[idx] as any)[field] = value;
    if (field === "item_id") {
      const item = items.find(i => i.id === value);
      if (item) {
        newLines[idx].item_name = item.name;
      }
    }
    setLines(newLines);
  };
  const removeLine = (idx: number) => setLines(lines.filter((_, i) => i !== idx));
  const clearFilters = () => { setFilterDateFrom(""); setFilterDateTo(""); setFilterCustomer("all"); setFilterAgent("all"); setFilterStatus("all"); };

  const [shortageNotice, setShortageNotice] = useState<ShortageNotice | null>(null);
  /**
   * Stop an invoice going ahead (reserve, ship, pay) when the branch does not
   * have enough of something. Only the store counts: the sale takes from the
   * store, so warehouse stock has to be transferred in first.
   */
  const confirmStockOrAsk = async (invoiceId: string, action: "ship" | "pay" | "reserve", branchId?: string | null): Promise<boolean> => {
    try {
      const lineItems = await getInvoiceItems(invoiceId);
      const shortages = await checkStoreStock(
        lineItems.map((li: any) => ({
          item_id: li.item_id,
          variation_id: li.variation_id || null,
          quantity: li.quantity,
        })),
        branchId ?? activeBranchId ?? null,
        { includeWarehouse: false },
      );
      if (shortages.length === 0) return true;
      const verb = action === "ship" ? "shipped" : action === "reserve" ? "reserved" : "marked as paid";
      // Say which branch was counted: it is the invoice's, not always the one in the top bar.
      const checked = branches.find((b) => b.id === (branchId ?? activeBranchId));
      setShortageNotice({
        title: "Not enough stock",
        description: `This invoice can't be ${verb}: ${shortages.length === 1 ? "1 product is" : `${shortages.length} products are`} lacking in the ${checked ? `${checked.branch_name} ` : ""}store. Transfer from the warehouse, restock, or edit the invoice to the quantity available.`,
        shortages,
      });
      return false;
    } catch (e: any) {
      toast.error(`Could not check stock: ${e?.message || "try again"}`);
      return false;
    }
  };


  /**
   * Row actions for one invoice. Defined once so the desktop table and the
   * mobile card cannot drift apart as statuses and permissions change.
   */
  const renderInvoiceActions = (inv: any) => {
    const locked = isInvoiceLocked(inv.status) && !isAdmin;
    const busy = busyInvoices.has(inv.id);
    return (
      <>
                    <Button variant="ghost" size="icon" onClick={() => openPreview(inv)} title="Preview & Download PDF" className="h-7 w-7 rounded-md text-muted-foreground hover:text-foreground"><FileDown className="h-3.5 w-3.5" /></Button>
                    {(!locked || isAdmin) && (
                      <Button
                        variant="ghost"
                        size="icon"
                        onClick={() => openEdit(inv)}
                        title={locked ? "Locked — admins can still edit costs" : "Edit"}
                        className="h-7 w-7 rounded-md text-muted-foreground hover:text-foreground"
                      >
                        <Pencil className={`h-3.5 w-3.5 ${locked ? "text-amber-500" : ""}`} />
                      </Button>
                    )}
                    <Button variant="ghost" size="icon" onClick={() => setViewInv(inv.id)} className="h-7 w-7 rounded-md text-muted-foreground hover:text-foreground"><Eye className="h-3.5 w-3.5" /></Button>
                    {inv.status === "draft" && (
                      <>
                        <Button variant="ghost" size="icon" disabled={busy} onClick={async () => { if (await confirmStockOrAsk(inv.id, "reserve", inv.branch_id)) reserveMut.mutate(inv.id); }} title="Reserve order (allocate stock, not yet paid/shipped)" className="h-7 w-7 rounded-md text-muted-foreground hover:text-foreground"><BookmarkPlus className="h-3.5 w-3.5" /></Button>
                        <Button variant="ghost" size="icon" disabled={busy} onClick={async () => { if (await confirmStockOrAsk(inv.id, "ship", inv.branch_id)) shipMut.mutate(inv.id); }} title="Mark Shipped & Deduct Stock" className="h-7 w-7 rounded-md text-muted-foreground hover:text-foreground"><Truck className="h-3.5 w-3.5" /></Button>
                        <Button variant="ghost" size="icon" disabled={busy} onClick={async () => { if (await confirmStockOrAsk(inv.id, "pay", inv.branch_id)) openPayDialog(inv.id); }} title="Mark as Paid (without shipping)" className="h-7 w-7 rounded-md text-muted-foreground hover:text-foreground"><DollarSign className="h-3.5 w-3.5" /></Button>
                      </>
                    )}
                    {inv.status === "reserved" && (
                      <>
                        <Button variant="ghost" size="icon" disabled={busy} onClick={() => convertMut.mutate(inv.id)} title="Convert to open sales order" className="h-7 w-7 rounded-md text-muted-foreground hover:text-foreground"><ArrowRightCircle className="h-3.5 w-3.5 text-primary" /></Button>
                        <Button variant="ghost" size="icon" disabled={busy} onClick={() => shipMut.mutate(inv.id)} title="Mark as Shipped / Picked Up" className="h-7 w-7 rounded-md text-muted-foreground hover:text-foreground"><Truck className="h-3.5 w-3.5" /></Button>
                        <Button variant="ghost" size="icon" disabled={busy} onClick={() => openPayDialog(inv.id)} title="Mark as Paid" className="h-7 w-7 rounded-md text-muted-foreground hover:text-foreground"><DollarSign className="h-3.5 w-3.5" /></Button>
                        <Button variant="ghost" size="icon" disabled={busy} onClick={() => { if (window.confirm("Recall this reserved order? It will return to Draft and allocated stock will be restored to inventory.")) revertMut.mutate(inv.id); }} title="Recall reservation (return to draft, restore stock)" className="h-7 w-7 rounded-md text-muted-foreground hover:text-foreground"><Undo2 className="h-3.5 w-3.5" /></Button>
                        <Button variant="ghost" size="icon" disabled={busy} onClick={() => { if (window.confirm("Cancel this reserved order? Allocated stock will be returned to inventory and the order will be marked Cancelled.")) cancelMut.mutate(inv.id); }} title="Cancel reservation & restore stock" className="h-7 w-7 rounded-md text-muted-foreground hover:text-destructive hover:bg-destructive/10"><XCircle className="h-3.5 w-3.5" /></Button>
                      </>
                    )}
                    {inv.status === "confirmed" && (
                      <>
                        <Button variant="ghost" size="icon" disabled={busy} onClick={() => openPayDialog(inv.id)} title="Mark as Paid" className="h-7 w-7 rounded-md text-muted-foreground hover:text-foreground"><DollarSign className="h-3.5 w-3.5" /></Button>
                        <Button variant="ghost" size="icon" disabled={busy} onClick={() => revertMut.mutate(inv.id)} title="Revert to Draft (unlock)" className="h-7 w-7 rounded-md text-muted-foreground hover:text-foreground"><Undo2 className="h-3.5 w-3.5" /></Button>
                      </>
                    )}
                    {inv.status === "shipped" && (
                      <>
                        <Button variant="ghost" size="icon" disabled={busy} onClick={() => openPayDialog(inv.id)} title="Mark as Paid (auto-completes order)" className="h-7 w-7 rounded-md text-muted-foreground hover:text-foreground"><DollarSign className="h-3.5 w-3.5" /></Button>
                        <Button variant="ghost" size="icon" disabled={busy} onClick={() => revertMut.mutate(inv.id)} title="Revert to Draft (unlock)" className="h-7 w-7 rounded-md text-muted-foreground hover:text-foreground"><Undo2 className="h-3.5 w-3.5" /></Button>
                      </>
                    )}
                    {inv.status === "paid" && (
                      <>
                        <Button variant="ghost" size="icon" disabled={busy} onClick={() => shipMut.mutate(inv.id)} title="Mark as Shipped / Picked Up (auto-completes order)" className="h-7 w-7 rounded-md text-muted-foreground hover:text-foreground"><Truck className="h-3.5 w-3.5" /></Button>
                        <Button variant="ghost" size="icon" disabled={busy} onClick={() => revertMut.mutate(inv.id)} title="Revert to Draft (unlock)" className="h-7 w-7 rounded-md text-muted-foreground hover:text-foreground"><Undo2 className="h-3.5 w-3.5" /></Button>
                      </>
                    )}
                    {(inv.status === "unpaid" || inv.status === "completed" || inv.status === "cancelled") && (
                      <Button variant="ghost" size="icon" disabled={busy} onClick={() => revertMut.mutate(inv.id)} title="Revert to Draft (unlock)" className="h-7 w-7 rounded-md text-muted-foreground hover:text-foreground"><Undo2 className="h-3.5 w-3.5" /></Button>
                    )}

                    {isAdmin && !locked && (
                      <Button variant="ghost" size="icon" onClick={() => deleteMut.mutate(inv.id)} title="Delete (admin only) — restores stock if previously deducted" className="h-7 w-7 rounded-md text-muted-foreground hover:text-destructive hover:bg-destructive/10"><Trash2 className="h-3.5 w-3.5" /></Button>
                    )}
      </>
    );
  };

  return (
    <div className="space-y-6">
      <StockShortageDialog notice={shortageNotice} onClose={() => setShortageNotice(null)} />
      <div className="page-toolbar">
        <div className="page-header mb-0">
          <h1 className="page-title">Invoices</h1>
          <p className="page-description"><BranchScope /> · {filtered.length} invoice{filtered.length !== 1 ? "s" : ""}{filtered.length !== invoices.length ? ` (filtered from ${invoices.length})` : ""}</p>
          {/* The flag has to sit where people look, or the gap is only found on
              the day a customer is standing there with a faulty unit. */}
          {(Object.keys(missingSerials).length > 0 || serialsOnly) && (
            <button
              type="button"
              onClick={() => setSerialsOnly((v) => !v)}
              className={cn(
                "mt-0.5 text-xs underline underline-offset-2",
                serialsOnly ? "font-medium text-warning" : "text-warning hover:opacity-80",
              )}
            >
              {Object.keys(missingSerials).length} invoice{Object.keys(missingSerials).length !== 1 ? "s" : ""} missing serial numbers
              {serialsOnly ? " \u00b7 showing only these" : " \u00b7 show them"}
            </button>
          )}
        </div>
        <div className="toolbar-actions">
          {selectedIds.size > 0 && (
            <>
              {isAdmin && (
                <SelectedInvoiceCostBulkEdit
                  selectedIds={Array.from(selectedIds)}
                  invoices={invoices as any[]}
                  onSuccess={() => queryClient.invalidateQueries({ queryKey: ["invoices"] })}
                />
              )}
              {anySelectedLocked ? (
                <span className="inline-flex items-center gap-1 text-xs text-amber-600 px-2">
                  <Lock className="h-3.5 w-3.5" /> Selection contains locked invoices — status/delete bulk actions disabled
                </span>
              ) : (
                <>
                  <BulkEditDialog
                    selectedIds={Array.from(selectedIds)}
                    entityLabel="invoices"
                    fields={[
                      { key: "status", label: "Status", type: "select", options: [
                        { value: "draft", label: "Not Shipped" },
                        { value: "reserved", label: "Reserved" },
                        { value: "confirmed", label: "Shipped (legacy)" },
                        { value: "shipped", label: "Shipped" },
                        { value: "paid", label: "Paid (pending shipment)" },
                        { value: "completed", label: "Completed" },
                        { value: "cancelled", label: "Cancelled" },
                        { value: "unpaid", label: "Unpaid" },
                      ]},

                      { key: "sales_agent", label: "Sales Agent", type: "select", options: salesAgents.map((a: any) => ({ value: a.name, label: a.name })) },
                      { key: "due_date", label: "Due Date", type: "date" },
                      { key: "notes", label: "Notes", type: "textarea" },
                    ] as BulkField[]}
                    updateOne={async (id, patch) => { await updateInvoice(id, patch as any); }}
                    onSuccess={() => { queryClient.invalidateQueries({ queryKey: ["invoices"] }); setSelectedIds(new Set()); }}
                  />
                  {isAdmin && (
                    <Button variant="destructive" size="sm" onClick={() => bulkDeleteMut.mutate()} disabled={bulkDeleteMut.isPending}>
                      <Trash2 className="h-4 w-4 mr-1" /> Delete {selectedIds.size} selected
                    </Button>
                  )}
                </>
              )}
            </>
          )}
          <div className="relative">
            <Search className="h-3.5 w-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search invoice #, customer, agent..."
              className="h-9 pl-8 text-sm w-[260px]"
            />
          </div>
          <Button variant="outline" size="sm" onClick={() => setShowFilters(!showFilters)} className="rounded-lg h-9 px-3 text-sm">
            <Filter className="h-4 w-4 mr-1.5" /> Filters
          </Button>
          <ExportButton
            data={filtered}
            columns={{
              "Invoice #": (r: any) => docNo(r.invoice_number),
              "Date": (r: any) => r.invoice_date,
              "Customer": (r: any) => r.customers?.name || "",
              "Sales Agent": (r: any) => r.sales_agent || "",
              "Status": (r: any) => r.status,
              "Due Date": (r: any) => r.due_date || "",
              "Invoice Total": (r: any) => r.total_amount,
              "Notes": (r: any) => r.notes || "",
            }}
            childItems={{
              table: "invoice_items",
              foreignKey: "invoice_id",
              select: "*, items(name, sku), item_variations(name, sku)",
              columns: {
                "Item Name": (li: any) => li.item_variations?.name || li.item_name || li.items?.name || "",
                "SKU": (li: any) => li.item_variations?.sku || li.items?.sku || "",
                "Variation": (li: any) => li.item_variations?.name || "",
                "Quantity": (li: any) => Number(li.quantity || 0),
                "Price Before Discount": (li: any) => loadDiscount(li).price,
                "Discount": (li: any) => discountText(li.discount, (n) => n.toFixed(2)),
                "Unit Price": (li: any) => Number(li.unit_price || 0),
                "Line Total": (li: any) => Number(li.quantity || 0) * Number(li.unit_price || 0),
              },
            }}
            dateField={(r: any) => r.invoice_date || ""}
            fileName="Invoices"
          />
          <Button onClick={() => { resetForm(); setCreateOpen(true); }} className="rounded-lg h-9 px-4 text-sm font-medium">
            <Plus className="h-4 w-4 mr-1.5" /> New Invoice
          </Button>
        </div>
      </div>

      {/* One row that scrolls sideways on a phone, instead of wrapping into three. */}
      <div className="flex gap-1 overflow-x-auto rounded-lg border bg-card p-0.5 sm:flex-wrap [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {([
          { key: "all", label: `All (${filtered.length})` },
          { key: "reserved", label: `Reserved (${bucketCounts.reserved})` },
          { key: "not_shipped", label: `Not Shipped (${bucketCounts.not_shipped})` },
          { key: "awaiting_payment", label: `Awaiting Payment (${bucketCounts.awaiting_payment})` },
          { key: "awaiting_shipment", label: `Paid · Pending Ship (${bucketCounts.awaiting_shipment})` },
          { key: "completed", label: `Completed (${bucketCounts.completed})` },
          { key: "cancelled", label: `Cancelled (${bucketCounts.cancelled})` },
        ] as const).map((b) => (
          <button
            key={b.key}
            type="button"
            onClick={() => setQuickFilter(b.key as any)}
            className={`shrink-0 whitespace-nowrap px-3 h-8 text-xs font-medium rounded-md transition-colors ${
              quickFilter === b.key
                ? "bg-primary/10 text-primary"
                : "text-muted-foreground hover:bg-muted"
            }`}
          >
            {b.label}
          </button>
        ))}
      </div>


      {showFilters && (
        <div className="filter-bar">
          <div className="space-y-1 sm:w-64">
            <Label className="text-xs font-medium">Date</Label>
            <DateRangeFilter
              from={filterDateFrom}
              to={filterDateTo}
              onChange={(f, t) => { setFilterDateFrom(f); setFilterDateTo(t); }}
            />
          </div>
          <div className="space-y-1">
            <Label className="text-xs font-medium">Customer</Label>
            <Popover open={customerFilterOpen} onOpenChange={setCustomerFilterOpen}>
              <PopoverTrigger asChild>
                <Button variant="outline" role="combobox" className="h-9 sm:h-8 sm:w-44 text-sm justify-between font-normal">
                  <span className="truncate">
                    {filterCustomer === "all"
                      ? `All Customers (${availableCustomers.length})`
                      : (customers.find(c => c.id === filterCustomer)?.name || "Select")}
                  </span>
                  <ChevronsUpDown className="h-3.5 w-3.5 opacity-50 shrink-0" />
                </Button>
              </PopoverTrigger>
              <PopoverContent className="w-64 p-0" align="start">
                <Command>
                  <CommandInput placeholder="Search customer..." className="h-9" />
                  <CommandList>
                    <CommandEmpty>No customers found</CommandEmpty>
                    <CommandGroup>
                      <CommandItem value="all" onSelect={() => { setFilterCustomer("all"); setCustomerFilterOpen(false); }}>
                        <Check className={cn("mr-2 h-4 w-4", filterCustomer === "all" ? "opacity-100" : "opacity-0")} />
                        All Customers ({availableCustomers.length})
                      </CommandItem>
                      {availableCustomers.map(c => (
                        <CommandItem key={c.id} value={c.name} onSelect={() => { setFilterCustomer(c.id); setCustomerFilterOpen(false); }}>
                          <Check className={cn("mr-2 h-4 w-4", filterCustomer === c.id ? "opacity-100" : "opacity-0")} />
                          {c.name}
                        </CommandItem>
                      ))}
                    </CommandGroup>
                  </CommandList>
                </Command>
              </PopoverContent>
            </Popover>
          </div>
          <div className="space-y-1">
            <Label className="text-xs font-medium">Sales Agent</Label>
            <Select value={filterAgent} onValueChange={setFilterAgent}>
              <SelectTrigger className="h-9 sm:h-8 sm:w-44 text-sm"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All Agents ({availableAgents.length})</SelectItem>
                {availableAgents.map((a: any) => <SelectItem key={a.id} value={a.name}>{a.name}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          {resellers.length > 0 && (
            <div className="space-y-1">
              <Label className="text-xs font-medium">Source</Label>
              <Select value={filterSource} onValueChange={setFilterSource}>
                <SelectTrigger className="h-9 sm:h-8 sm:w-44 text-sm"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All sources</SelectItem>
                  <SelectItem value="direct">Direct (sales agent)</SelectItem>
                  <SelectItem value="via">Via any reseller</SelectItem>
                  {resellers.map((r) => <SelectItem key={r.id} value={r.id}>Via {r.name}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
          )}
          <div className="space-y-1">
            <Label className="text-xs font-medium">Status</Label>
            <Select value={filterStatus} onValueChange={setFilterStatus}>
              <SelectTrigger className="h-9 sm:h-8 sm:w-40 text-sm"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All Statuses</SelectItem>
                {([
                  { v: "draft", l: "Not Shipped" },
                  { v: "reserved", l: "Reserved" },
                  { v: "confirmed", l: "Shipped (legacy)" },
                  { v: "shipped", l: "Shipped, not paid" },
                  { v: "paid", l: "Paid, pending ship" },
                  { v: "completed", l: "Completed" },
                  { v: "cancelled", l: "Cancelled" },
                  { v: "unpaid", l: "Unpaid" },
                ] as const).filter(s => availableStatuses.has(s.v)).map(s => (
                  <SelectItem key={s.v} value={s.v}>{s.l}</SelectItem>
                ))}

              </SelectContent>
            </Select>
          </div>
          <Button variant="ghost" size="sm" onClick={clearFilters} className="h-8 text-xs">Clear</Button>
        </div>
      )}


      <Dialog open={createOpen} onOpenChange={handleClose}>
        <DialogContent className="max-w-2xl max-h-[90vh] overflow-y-auto">
          <DialogHeader><DialogTitle className="text-lg">{editId ? "Edit Invoice" : "New Invoice"}</DialogTitle></DialogHeader>
          <div className="grid gap-4 pt-2">
            {/* Only when the toolbar says "All branches". With a branch already
                chosen there is nothing to ask, and asking twice invites the two
                to disagree. */}
            {!activeBranchId && (
              <div className="space-y-1.5">
                <Label className="text-xs font-medium">Branch</Label>
                <Select value={form.branch_id} onValueChange={(v) => setForm({ ...form, branch_id: v })}>
                  <SelectTrigger className="h-9"><SelectValue placeholder="Which branch is this invoice for?" /></SelectTrigger>
                  <SelectContent>
                    {branches.map((b) => (
                      <SelectItem key={b.id} value={b.id}>{b.branch_name} ({b.branch_code})</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {!form.branch_id && (
                  <p className="text-[11px] text-muted-foreground">
                    Needed before this invoice can be saved. Stock shown below follows your choice.
                  </p>
                )}
              </div>
            )}
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label className="text-xs font-medium">Customer</Label>
                <CustomerSearchWithCreate customers={customers} value={form.customer_id} onChange={handleCustomerChange} />
                {/* Always shown, even before any reseller exists — hidden, nobody
                    could tell the option was there. Reads "None — direct" by default. */}
                <ResellerSelect
                  value={form.reseller_id}
                  onChange={(reseller_id) => setForm((f) => ({ ...f, reseller_id }))}
                  resellers={resellers}
                  excludeId={form.customer_id}
                  className="h-8 text-xs"
                  labelled
                />
              </div>
              <div className="space-y-1.5">
                <Label className="text-xs font-medium">Sales Agent</Label>
                {!addingAgent ? (
                  <div className="flex gap-1.5">
                    <Select value={form.sales_agent} onValueChange={v => { setForm({ ...form, sales_agent: v }); setAgentAutoFilled(false); }}>
                      <SelectTrigger className="h-9"><SelectValue placeholder="Select agent" /></SelectTrigger>
                      <SelectContent>
                        {salesAgents.map((a: any) => <SelectItem key={a.id} value={a.name}>{a.name}</SelectItem>)}
                      </SelectContent>
                    </Select>
                    <Button type="button" variant="outline" size="icon" className="h-9 w-9 shrink-0" onClick={() => setAddingAgent(true)} title="Add new agent"><Plus className="h-3.5 w-3.5" /></Button>
                  </div>
                ) : (
                  <div className="flex gap-1.5">
                    <Input value={newAgentName} onChange={e => setNewAgentName(e.target.value)} className="h-9" placeholder="New agent name" autoFocus />
                    <Button type="button" size="sm" className="h-9 px-3 text-xs" disabled={!newAgentName.trim() || addAgentMut.isPending} onClick={() => addAgentMut.mutate(newAgentName.trim())}>Save</Button>
                    <Button type="button" variant="ghost" size="sm" className="h-9 px-2 text-xs" onClick={() => { setAddingAgent(false); setNewAgentName(""); }}>Cancel</Button>
                  </div>
                )}
                {agentAutoFilled && form.sales_agent && (
                  <p className="text-[10px] text-muted-foreground">Auto-filled from customer's latest transaction</p>
                )}
              </div>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div className="space-y-1.5">
                <Label className="text-xs font-medium">Invoice Date</Label>
                <DateField
                  value={form.invoice_date}
                  onChange={v => {
                    // Terms count from the invoice date, so moving it moves the due date.
                    const days = parseInt(form.payment_terms);
                    const due = v && !isNaN(days) && days >= 0 ? format(addDays(parseISO(v), days), "yyyy-MM-dd") : form.due_date;
                    setForm({ ...form, invoice_date: v, due_date: due });
                  }}
                />
              </div>
              <div className="space-y-1.5">
                <Label className="text-xs font-medium">Payment Terms (days)</Label>
                <Input type="number" min={0} value={form.payment_terms} onChange={e => {
                  const v = e.target.value;
                  const days = parseInt(v);
                  let due = form.due_date;
                  if (!isNaN(days) && days >= 0) {
                    const base = form.invoice_date ? parseISO(form.invoice_date) : new Date();
                    due = format(addDays(base, days), "yyyy-MM-dd");
                  }
                  setForm({ ...form, payment_terms: v, due_date: due });
                }} className="h-9" placeholder="e.g. 30" />
              </div>
              <div className="space-y-1.5">
                <Label className="text-xs font-medium">Due Date</Label>
                <DateField value={form.due_date} onChange={v => setForm({ ...form, due_date: v })} />
              </div>
            </div>
            <div className="space-y-1.5">
              <Label className="text-xs font-medium">Notes</Label>
              <Textarea value={form.notes} onChange={e => setForm({ ...form, notes: e.target.value })} className="resize-none" rows={2} />
            </div>

            <div>
              <div className="flex items-center justify-between mb-3">
                <Label className="text-xs font-medium">Line Items</Label>
                <Button variant="outline" size="sm" onClick={lineAdder.add} className="h-7 rounded-md text-xs"><Plus className="h-3 w-3 mr-1" /> Add</Button>
              </div>
              <div className="space-y-2" {...lineAdder.listProps}>
                {lines.map((line, idx) => {
                  const selectedItem = items.find(i => i.id === line.item_id);
                  return (
                    <div key={idx} {...dragLines.rowProps(idx)} className={cn("border rounded-md p-2 sm:border-0 sm:p-0 sm:py-1", dragLines.rowClass(idx))}>
                      <div className="grid grid-cols-1 sm:grid-cols-[36px_1fr_84px_112px_96px_96px] sm:items-center gap-2">
                        {/* A number makes it possible to say "move line 3 up". */}
                        <DragHandle index={idx} {...dragLines.handleProps(idx)} className="sm:justify-end" />
                        <ItemSearch
                          items={items}
                          value={line.item_id}
                          variationId={line.variation_id}
                          customName={line.item_name}
                          onChange={(itemId, item, customName, variation) => {
                            const prev = lines[idx];
                            // A new product starts with no price; it's looked up below.
                            const base = { ...prev, savedPrice: false, model: undefined, list: undefined };
                            const next: LineItem = variation && item
                              ? { ...base, item_id: item.id, item_name: variation.name, variation_id: variation.id, unit_price: "", priceSource: undefined }
                              : itemId
                                ? { ...base, item_id: itemId, item_name: item?.name || "", variation_id: null, unit_price: "", priceSource: undefined }
                                : isAutoPriced(prev)
                                  ? { ...base, item_id: "", item_name: customName || "", variation_id: null, unit_price: "", priceSource: undefined }
                                  : { ...base, item_id: "", item_name: customName || "", variation_id: null };
                            setLines(lines.map((l, i) => (i === idx ? next : l)));
                            if (next.item_id) repriceLine(idx, next);
                          }}
                          placeholder="Search item or variation..."
                          allowCustom
                        />
                        <div className="grid grid-cols-[1fr_1fr_1fr_auto] gap-2 sm:contents">
                          <Input type="number" inputMode="decimal" step="any" min={0} value={line.quantity} onChange={e => updateLine(idx, "quantity", e.target.value)} className="h-9 text-sm numeric-field" placeholder="Qty" />
                          <Input type="number" inputMode="decimal" step="any" min={0} value={line.unit_price} onChange={e => { const v = e.target.value; setLines(lines.map((l, i) => i === idx ? { ...l, unit_price: v, priceSource: v === "" ? undefined : "manual" } : l)); }} className="h-9 text-sm numeric-field" placeholder="Price" />
                          <DiscountInput
                            value={line.discount ?? ""} mode={line.discountMode ?? "pct"}
                            invalid={!!parseDiscount(line.discount ?? "", line.discountMode ?? "pct", parsePrice(line.unit_price)).error}
                            onChange={(v, m) => setLines(lines.map((l, i) => i === idx ? { ...l, discount: v, discountMode: m } : l))}
                          />
                          <div className="flex items-center gap-0.5">
                            <Button variant="ghost" size="icon" onClick={() => setLines(moveItem(lines, idx, idx - 1))} disabled={idx === 0} className="h-9 w-7" title="Move up"><ArrowUp className="h-3.5 w-3.5" /></Button>
                            <Button variant="ghost" size="icon" onClick={() => setLines(moveItem(lines, idx, idx + 1))} disabled={idx === lines.length - 1} className="h-9 w-7" title="Move down"><ArrowDown className="h-3.5 w-3.5" /></Button>
                            <Button variant="ghost" size="icon" onClick={() => removeLine(idx)} className="h-9 w-7" title="Remove line"><Trash2 className="h-3.5 w-3.5 text-muted-foreground" /></Button>
                          </div>
                        </div>
                      </div>
                      {/* What this line comes to, so the arithmetic is visible
                          rather than only in the total at the bottom. */}
                      {Number(line.quantity) > 0 && Number(line.unit_price) > 0 && (
                        <p className="mt-1 text-[11px] text-muted-foreground text-right tabular-nums">
                          {Number(line.quantity)} × {peso(lineNet(line))}
                          {lineNet(line) !== parsePrice(line.unit_price) && <> ({peso(parsePrice(line.unit_price))} less {discountText((line.discountMode ?? "pct") === "pct" ? `${line.discount}%` : line.discount, peso)})</>}
                          {" "}= <span className="font-medium text-foreground">{peso(parseQty(line.quantity) * lineNet(line))}</span>
                        </p>
                      )}
                      {line.priceSource && Number(line.unit_price) > 0 && (
                        <p className="mt-1 ml-1">
                          <span className={cn("inline-flex items-center rounded border px-1.5 py-0.5 text-[11px]", priceSourceClass(line.priceSource))}>
                            Price from:&nbsp;<span className="font-semibold">{priceSourceLabel(line.priceSource)}</span>
                          </span>
                        </p>
                      )}
                      {selectedItem && <p className="text-[11px] text-muted-foreground mt-0.5 ml-1">In stock: {selectedItem.quantity}{(selectedItem.units_per_stock ?? 1) > 1 && (selectedItem.open_roll_remaining ?? 0) > 0 ? ` + ${selectedItem.open_roll_remaining}${selectedItem.base_unit || 'm'} open` : ''}</p>}
                      {(() => {
                        // Plain lines only: a variation counts in packs or metres, checked when it goes ahead.
                        if (!selectedItem || line.variation_id) return null;
                        const wanted = lines
                          .filter((l) => l.item_id === line.item_id && !l.variation_id)
                          .reduce((sum, l) => sum + (parseQty(l.quantity) || 0), 0);
                        const have = Math.max(Number(selectedItem.quantity || 0), 0);
                        if (wanted <= have) return null;
                        return (
                          <p className="mt-1 ml-1 flex items-center gap-1 text-[11px] font-medium text-destructive">
                            <AlertTriangle className="h-3 w-3 shrink-0" />
                            Lacking {Number((wanted - have).toFixed(3))}: only {have} in stock. Can't be reserved, shipped or paid until restocked.
                          </p>
                        );
                      })()}
                      {selectedItem && Number(line.unit_price) > 0 && (() => {
                        const variation = line.variation_id ? (allVariations as any[]).find((v) => v.id === line.variation_id) : null;
                        const dp = dealerPriceOf(selectedItem, variation);
                        const band = priceBand(lineNet(line), dp);
                        if (!dp || band === "N" || !band) return null;
                        return (
                          <p className="text-[11px] text-amber-600 dark:text-amber-400 mt-1 ml-1">
                            ⚠ {band === "BD2"
                              ? `Below DP2 ${peso(dp2Of(dp))} (DP ${peso(dp)})`
                              : `Below DP ${peso(dp)}`}
                          </p>
                        );
                      })()}
                      {(line.item_id || line.item_name) && (line.unit_price === "" || Number(line.unit_price) <= 0) && (
                        <p className="text-[11px] text-amber-600 dark:text-amber-400 mt-1 ml-1">⚠ No price set for this item</p>
                      )}
                      {selectedItem && form.customer_id && (
                        <CustomerPriceHint
                          customerId={form.customer_id}
                          itemId={line.item_id}
                          variationId={line.variation_id}
                          standardPrice={Number(selectedItem.selling_price)}
                          costPrice={Number(selectedItem.cost_price)}
                          currentPrice={lineNet(line)}
                        />
                      )}
                    </div>
                  );
                })}
              </div>
              <Button variant="outline" size="sm" onClick={lineAdder.add} className="mt-2 h-8 w-full border-dashed text-xs text-muted-foreground"><Plus className="h-3 w-3 mr-1" /> Add Item</Button>
              <div className="flex justify-end mt-3 pt-3 border-t">
                <span className="text-sm font-semibold">Total: {peso(lines.reduce((s, l) => s + parseQty(l.quantity) * lineNet(l), 0))}</span>
              </div>
            </div>
            {hasMissingPrice && (
              <div className="rounded-md border border-amber-300 bg-amber-50 dark:bg-amber-950/30 px-3 py-2 text-xs text-amber-900 dark:text-amber-200">
                Warning: One or more items do not have a price. You can still save this invoice.
              </div>
            )}
            <Button
              onClick={() => editId ? editMut.mutate() : createMut.mutate()}
              disabled={createMut.isPending || editMut.isPending}
              className="rounded-lg h-9"
            >
              {editId ? "Update Invoice" : "Create Invoice"}
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      <Dialog open={!!viewInv} onOpenChange={() => setViewInv(null)}>
        <DialogContent className="max-w-lg max-h-[90vh] overflow-y-auto">
          <DialogHeader><DialogTitle className="text-lg">Invoice Details</DialogTitle></DialogHeader>
          {(() => {
            const inv: any = invoices.find((i: any) => i.id === viewInv);
            if (!inv) return null;
            return (
              <div className="space-y-2 text-sm">
                {isInvoiceLocked(inv.status) && (
                  <div className="flex items-start gap-2 rounded-md border border-amber-300 bg-amber-50 dark:bg-amber-950/30 p-2.5 text-xs text-amber-900 dark:text-amber-200">
                    <Lock className="h-3.5 w-3.5 mt-0.5 shrink-0" />
                    <span>
                      {isAdmin
                        ? "This invoice is settled. You can still edit it as an admin — a payment already posted to an account will not be restated by the change."
                        : INVOICE_LOCK_MESSAGE}
                    </span>
                  </div>
                )}
                {inv.payment_method && (
                  <div className="text-muted-foreground">Payment Method: <span className="font-medium text-foreground">{inv.payment_method}</span></div>
                )}
                {inv.payment_reference && (
                  <div className="text-muted-foreground">Reference #: <span className="font-medium text-foreground">{inv.payment_reference}</span></div>
                )}
                {/* The money that arrived was not the money invoiced. Shown with
                    the note it carries, which anyone can still fill in. */}
                {inv.amount_received != null && (
                  <PaymentVarianceNote
                    invoiceId={inv.id}
                    total={Number(inv.total_amount || 0)}
                    received={Number(inv.amount_received)}
                    note={inv.payment_variance_note || ""}
                    onSaved={() => queryClient.invalidateQueries({ queryKey: ["invoices"] })}
                  />
                )}
                {paymentReferenceUrls(inv.payment_reference_url).length > 0 && (
                  <div className="pt-2 flex flex-wrap gap-2">
                    {paymentReferenceUrls(inv.payment_reference_url).map((u, i) => (
                      <a key={u} href={u} target="_blank" rel="noreferrer">
                        <img src={u} alt={`Payment reference ${i + 1}`} className="max-h-48 rounded border" />
                      </a>
                    ))}
                  </div>
                )}
              </div>
            );
          })()}
          <div className="data-table-wrapper mt-2">
            <Table>
              <TableHeader><TableRow>
                <TableHead className="text-xs">SKU</TableHead>
                <TableHead className="text-xs">Item</TableHead>
                <TableHead className="text-xs">Qty</TableHead>
                <TableHead className="text-xs text-right">Price</TableHead>
                {isAdmin && <TableHead className="text-xs text-right">Cost</TableHead>}
                {isAdmin && <TableHead className="text-xs text-right">Profit</TableHead>}
                <TableHead className="text-xs text-right">Total</TableHead>
              </TableRow></TableHeader>
              <TableBody>
                {invItems.map(ii => {
                  const fin = isAdmin
                    ? (finByLine.get(ii.id) ?? finByItem.get(`${(ii as any).item_id}::${(ii as any).variation_id || ""}`))
                    : undefined;
                  return (
                    <TableRow key={ii.id}>
                       <TableCell className="tabular-nums text-xs text-primary font-medium">{(ii as any).item_variations?.sku || ii.items?.sku || "—"}</TableCell>
                       <TableCell className="text-sm font-medium">{(ii as any).item_variations?.name || (ii as any).item_name || ii.items?.name || "—"}</TableCell>
                      <TableCell className="text-sm">{ii.quantity}</TableCell>
                      <TableCell className="text-sm text-right">
                        {peso(Number(ii.unit_price))}
                        {(ii as any).discount && (
                          <div className="text-[11px] text-muted-foreground whitespace-nowrap">
                            <s>{peso(loadDiscount(ii as any).price)}</s> less {discountText((ii as any).discount, peso)}
                          </div>
                        )}
                      </TableCell>
                      {isAdmin && (
                        <TableCell className="text-sm text-right text-muted-foreground">
                          <InvoiceCostCell fin={fin} invoiceId={viewInv!} />
                        </TableCell>
                      )}

                      {isAdmin && (
                        <TableCell className={`text-sm text-right font-medium ${fin && fin.line_profit != null && Number(fin.line_profit) < 0 ? "text-destructive" : "text-success"}`}>
                          {fin && fin.line_profit != null ? peso(Number(fin.line_profit)) : <span className="text-muted-foreground text-xs">N/A</span>}
                        </TableCell>
                      )}
                      <TableCell className="text-sm text-right font-medium">{peso(ii.quantity * Number(ii.unit_price))}</TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
          {viewInv && <InvoiceSerialsPanel invoiceId={viewInv} />}
          {isAdmin && invFinancial && (
            <div className="mt-3 rounded-lg border bg-primary/5 p-3 space-y-1.5">
              <p className="text-xs font-semibold text-muted-foreground">Financial Summary (Admin only)</p>
              <div className="grid grid-cols-2 gap-2 text-sm">
                <div className="text-muted-foreground">Total Sales</div>
                <div className="text-right font-medium tabular-nums">{peso(Number(invFinancial.total_sales))}</div>
                <div className="text-muted-foreground">Total Cost</div>
                <div className="text-right font-medium tabular-nums">{peso(Number(invFinancial.total_cost))}</div>
                <div className="text-muted-foreground">Gross Profit</div>
                <div className={`text-right font-semibold tabular-nums ${Number(invFinancial.total_profit) < 0 ? "text-destructive" : "text-success"}`}>
                  {peso(Number(invFinancial.total_profit))}
                </div>
                <div className="text-muted-foreground">Profit Margin</div>
                <div className={`text-right font-semibold tabular-nums ${Number(invFinancial.profit_margin) < 0 ? "text-destructive" : "text-success"}`}>
                  {Number(invFinancial.profit_margin).toFixed(2)}%
                </div>
              </div>
            </div>
          )}
          {isAdmin && !invFinancial && viewInv && (() => {
            const inv: any = invoices.find((i: any) => i.id === viewInv);
            if (!inv) return null;
            if (inv.status === "paid" || inv.status === "completed") return null;
            return (
              <div className="mt-3 rounded-md border border-dashed p-3 text-xs text-muted-foreground">
                Financial summary will appear once this invoice is marked Paid.
              </div>
            );
          })()}
          {isAdmin && viewInv && (
            <InvoiceCostTools
              invoiceId={viewInv}
              fins={invItems.map((ii: any) => finByItem.get(`${ii.item_id}::${ii.variation_id || ""}`)).filter(Boolean)}
              invoiceNumber={docNo((invoices.find((i: any) => i.id === viewInv) as any)?.invoice_number)}
            />
          )}

        </DialogContent>
      </Dialog>

      {/* Phones get stacked cards; the eight-column table below needs horizontal
          scrolling on a narrow screen, which buries status and total. */}
      <div className="md:hidden space-y-2">
        {sortedInvoices.length === 0 ? (
          <div className="rounded-lg border bg-card">
            <div className="empty-state"><Receipt className="empty-state-icon" /><p className="text-sm">No invoices</p></div>
          </div>
        ) : (
          sortedInvoices.map((inv: any) => (
            <InvoiceMobileCard
              key={inv.id}
              invoice={inv}
              locked={isInvoiceLocked(inv.status)}
              selected={selectedIds.has(inv.id)}
              onToggleSelect={() => toggleOne(inv.id)}
              actions={renderInvoiceActions(inv)}
              missingSerials={missingSerials[inv.id] || 0}
              resellerName={inv.reseller_id ? customerNameById.get(inv.reseller_id) ?? "reseller" : null}
              renderDetails={() => <InvoiceLinesExpanded invoiceId={inv.id} branchId={inv.branch_id ?? activeBranchId ?? null} isAdmin={isAdmin} />}
            />
          ))
        )}
      </div>

      {selectedIds.size > 0 && (
        <div className="sticky top-2 z-20 mx-2 my-2 flex flex-wrap items-center gap-2 rounded-lg border bg-card/95 backdrop-blur px-3 py-2 shadow-md">
          <div className="flex items-center gap-2 mr-2">
            <span className="text-sm font-semibold">{selectedIds.size} selected</span>
            <div className="flex flex-wrap gap-1">
              {Object.entries(selectionStatusCounts).map(([s, n]) => (
                <span key={s} className="inline-flex items-center gap-1 rounded-md bg-muted px-1.5 py-0.5 text-[10px]">
                  <StatusBadge status={s} context="invoice" />
                  <span className="tabular-nums text-muted-foreground">×{n}</span>
                </span>
              ))}
            </div>
          </div>
          <div className="flex flex-wrap gap-1 ml-auto">
            {isAdmin && (
              <SelectedInvoiceCostBulkEdit
                selectedIds={Array.from(selectedIds)}
                invoices={invoices as any[]}
                onSuccess={() => queryClient.invalidateQueries({ queryKey: ["invoices"] })}
                trigger={
                  <Button size="sm" variant="outline" className="h-8" disabled={selectedIds.size === 0}>
                    <Pencil className="h-3.5 w-3.5 mr-1" /> Bulk Edit Costs
                  </Button>
                }
              />
            )}
            <Button
              size="sm"
              variant="outline"
              className="h-8"
              onClick={() => {
                // Start on the agent they already share, if they do.
                const names = new Set(
                  Array.from(selectedIds)
                    .map((id) => (invoices as any[]).find((i: any) => i.id === id)?.sales_agent || ""),
                );
                setBulkAgentName(names.size === 1 ? (Array.from(names)[0] as string) : "");
                setBulkAgentOpen(true);
              }}
            >
              <UserCog className="h-3.5 w-3.5 mr-1 text-primary" /> Sales Agent
            </Button>
            <Button size="sm" variant="outline" className="h-8" disabled={bulkStatusMut.isPending} onClick={() => bulkStatusMut.mutate("reserve")}>
              <BookmarkPlus className="h-3.5 w-3.5 mr-1 text-amber-600" /> Reserve
            </Button>
            <Button size="sm" variant="outline" className="h-8" disabled={bulkStatusMut.isPending} onClick={() => { setBulkPayMethod(cashPaymentOptions[0]?.name || "Cash"); setBulkPayOpen(true); }}>
              <DollarSign className="h-3.5 w-3.5 mr-1 text-primary" /> Paid
            </Button>
            <Button size="sm" variant="outline" className="h-8" disabled={bulkStatusMut.isPending} onClick={() => bulkStatusMut.mutate("ship")}>
              <Truck className="h-3.5 w-3.5 mr-1 text-success" /> Shipped
            </Button>
            <Button size="sm" variant="outline" className="h-8" disabled={bulkStatusMut.isPending} onClick={() => bulkStatusMut.mutate("complete")}>
              <CheckCircle className="h-3.5 w-3.5 mr-1 text-success" /> Completed
            </Button>
            <Button
              size="sm"
              variant="outline"
              className="h-8"
              disabled={bulkStatusMut.isPending}
              onClick={() => {
                if (window.confirm(`Cancel ${selectedIds.size} selected order(s)? Reserved stock will be returned to inventory.`)) {
                  bulkStatusMut.mutate("cancel");
                }
              }}
            >
              <XCircle className="h-3.5 w-3.5 mr-1 text-destructive" /> Cancel
            </Button>
            <Button size="sm" variant="ghost" className="h-8" onClick={() => setSelectedIds(new Set())}>Clear</Button>
          </div>
        </div>
      )}
      <div className="data-table-wrapper hidden md:block">

        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="w-8 px-1" />
              <TableHead className="w-10"><Checkbox checked={quickFiltered.length > 0 && selectedIds.size === quickFiltered.length} onCheckedChange={toggleAll} /></TableHead>
              <SortableHeader sortKey="invoice_number" label="Invoice #" sort={sort} onToggle={toggle} />
              <SortableHeader sortKey="customer" label="Customer" sort={sort} onToggle={toggle} />
              <SortableHeader sortKey="sales_agent" label="Sales Agent" sort={sort} onToggle={toggle} />
              <SortableHeader sortKey="invoice_date" label="Date" sort={sort} onToggle={toggle} />
              <SortableHeader sortKey="status" label="Status" sort={sort} onToggle={toggle} />
              <SortableHeader sortKey="total_amount" label="Total" sort={sort} onToggle={toggle} align="right" />
              <TableHead className="text-xs text-right w-28">Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {sortedInvoices.length === 0 ? (
              <TableRow><TableCell colSpan={9}><div className="empty-state"><Receipt className="empty-state-icon" /><p className="text-sm">No invoices</p></div></TableCell></TableRow>
            ) : sortedInvoices.map((inv: any) => {
              const locked = isInvoiceLocked(inv.status);
              const open = expandedIds.has(inv.id);
              return (
              <Fragment key={inv.id}>
              <TableRow className={cn(selectedIds.has(inv.id) ? "bg-muted/40" : "hover:bg-muted/30", open && "border-b-0")}>
                <TableCell className="w-8 px-1"><ExpandToggle open={open} onToggle={() => setExpandedIds((s) => toggleInSet(s, inv.id))} label="items" /></TableCell>
                <TableCell><Checkbox checked={selectedIds.has(inv.id)} onCheckedChange={() => toggleOne(inv.id)} /></TableCell>
                <TableCell className="tabular-nums text-xs font-semibold whitespace-nowrap">
                  <span className="inline-flex items-center gap-1">
                    {docNo(inv.invoice_number)}
                    {locked && <Lock className="h-3 w-3 text-amber-500" aria-label="Locked" />}
                    {/* An icon, like the lock beside it: the pill it replaced
                        was wide enough to wrap the invoice number onto a second
                        line. The count lives in the tooltip. */}
                    {!!missingSerials[inv.id] && (
                      <span
                        className="inline-flex"
                        title={`${missingSerials[inv.id]} serial${missingSerials[inv.id] === 1 ? "" : "s"} not recorded`}
                      >
                        <ShieldAlert
                          className="h-3 w-3 shrink-0 text-warning"
                          aria-label={`${missingSerials[inv.id]} serial${missingSerials[inv.id] === 1 ? "" : "s"} not recorded`}
                        />
                      </span>
                    )}
                  </span>
                </TableCell>
                <TableCell className="text-sm">
                  {inv.customers?.name || "—"}
                  {inv.reseller_id && (
                    <span className="block text-[11px] text-amber-700 dark:text-amber-400">
                      via {customerNameById.get(inv.reseller_id) ?? "reseller"}
                    </span>
                  )}
                </TableCell>
                <TableCell className="text-sm">{inv.sales_agent || "—"}</TableCell>
                <TableCell className="text-sm text-muted-foreground tabular-nums whitespace-nowrap">{inv.invoice_date}</TableCell>
                <TableCell><StatusBadge status={inv.status} context="invoice" /></TableCell>
                <TableCell className="text-right text-sm font-medium">
                  <div className="flex flex-col items-end gap-0.5">
                    <span className="tabular-nums">{peso(Number(inv.total_amount))}</span>
                    {/* Visible while scanning the list, so a payment that did
                        not match its invoice needs no opening to find. */}
                    <PaymentVarianceChip total={inv.total_amount} received={inv.amount_received} />
                  </div>
                </TableCell>
                <TableCell className="text-right">
                  <div className="flex justify-end gap-0.5">
                    {renderInvoiceActions(inv)}
                  </div>
                </TableCell>
              </TableRow>
              {open && (
                <TableRow className="bg-muted/20 hover:bg-muted/20">
                  <TableCell colSpan={9} className="pt-0 pl-12">
                    <InvoiceLinesExpanded invoiceId={inv.id} branchId={inv.branch_id ?? activeBranchId ?? null} isAdmin={isAdmin} />
                  </TableCell>
                </TableRow>
              )}
              </Fragment>
              );
            })}
          </TableBody>
        </Table>
      </div>

      {hiddenCount > 0 && (
        <div className="flex flex-col items-center gap-1.5 py-3">
          <p className="text-xs text-muted-foreground">
            Showing {sortedInvoices.length} of {sortedAll.length} invoices
          </p>
          <div className="flex gap-2">
            <Button variant="outline" size="sm" className="h-8 text-xs" onClick={() => setVisibleCount((n) => n + PAGE)}>
              Show {Math.min(PAGE, hiddenCount)} more
            </Button>
            {hiddenCount > PAGE && (
              <Button variant="ghost" size="sm" className="h-8 text-xs" onClick={() => setVisibleCount(sortedAll.length)}>
                Show all {sortedAll.length}
              </Button>
            )}
          </div>
        </div>
      )}

      {/* Reassigning the sales agent on several invoices at once. */}
      <Dialog open={bulkAgentOpen} onOpenChange={(o) => { if (!o) { setBulkAgentOpen(false); setBulkAddingAgent(false); setBulkNewAgentName(""); } }}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle className="text-base">
              Sales agent for {selectedIds.size} invoice{selectedIds.size === 1 ? "" : "s"}
            </DialogTitle>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1.5">
              <Label className="text-xs font-medium">Assign to</Label>
              {!bulkAddingAgent ? (
                <div className="flex gap-1.5">
                  <Select value={bulkAgentName} onValueChange={setBulkAgentName}>
                    <SelectTrigger className="h-9"><SelectValue placeholder="Select agent" /></SelectTrigger>
                    <SelectContent>
                      {salesAgents.map((a: any) => <SelectItem key={a.id} value={a.name}>{a.name}</SelectItem>)}
                    </SelectContent>
                  </Select>
                  <Button type="button" variant="outline" size="icon" className="h-9 w-9 shrink-0" title="Add new agent" onClick={() => setBulkAddingAgent(true)}>
                    <Plus className="h-3.5 w-3.5" />
                  </Button>
                </div>
              ) : (
                <div className="flex gap-1.5">
                  <Input
                    autoFocus
                    value={bulkNewAgentName}
                    onChange={(e) => setBulkNewAgentName(e.target.value)}
                    onKeyDown={(e) => { if (e.key === "Enter" && bulkNewAgentName.trim()) { e.preventDefault(); bulkAddAgentMut.mutate(bulkNewAgentName.trim()); } }}
                    placeholder="New agent name"
                    className="h-9"
                  />
                  <Button type="button" size="sm" className="h-9 shrink-0" disabled={!bulkNewAgentName.trim() || bulkAddAgentMut.isPending} onClick={() => bulkAddAgentMut.mutate(bulkNewAgentName.trim())}>
                    Add
                  </Button>
                  <Button type="button" variant="ghost" size="icon" className="h-9 w-9 shrink-0" onClick={() => { setBulkAddingAgent(false); setBulkNewAgentName(""); }}>
                    <X className="h-3.5 w-3.5" />
                  </Button>
                </div>
              )}
            </div>
            <p className="text-[11px] text-muted-foreground">
              Only who the sale is credited to changes. Nothing else on the invoice is
              touched, and this works on locked invoices as well.
            </p>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setBulkAgentOpen(false)}>Cancel</Button>
            <Button
              onClick={() => bulkAgentMut.mutate(bulkAgentName)}
              disabled={!bulkAgentName || bulkAgentMut.isPending}
            >
              {bulkAgentMut.isPending ? "Saving..." : `Assign to ${bulkAgentName || "…"}`}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <DocumentPreview open={previewOpen} onClose={() => setPreviewOpen(false)} data={previewData} />

      <Dialog open={!!serialWarning} onOpenChange={(o) => !o && setSerialWarning(null)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader><DialogTitle className="text-lg">Serial numbers missing</DialogTitle></DialogHeader>
          <div className="space-y-3">
            <p className="text-sm text-muted-foreground">
              The sale went through. These units left without a serial recorded, so a
              warranty claim on them cannot be traced back to this invoice.
            </p>
            <div className="space-y-1.5">
              {serialWarning?.lines.map((l) => (
                <div key={l.invoice_item_id} className="flex items-center justify-between gap-2 text-sm">
                  <span className="truncate">{l.item_name}</span>
                  <span className="shrink-0 font-medium text-warning">{l.recorded} of {l.needed}</span>
                </div>
              ))}
            </div>
            <p className="text-[11px] text-muted-foreground">
              They can be recorded any time from the invoice.
            </p>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setSerialWarning(null)}>Later</Button>
            <Button onClick={() => { if (serialWarning) setViewInv(serialWarning.id); setSerialWarning(null); }}>
              Record them now
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!payDialog} onOpenChange={(o) => !o && setPayDialog(null)}>
        <DialogContent className="max-w-sm">
          <DialogHeader><DialogTitle>Mark Invoice as Paid</DialogTitle></DialogHeader>
          <div className="space-y-3">
            <Label>Payment Method</Label>
            <Select value={payMethod} onValueChange={setPayMethod}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                {cashPaymentOptions.length === 0 && <SelectItem value="Cash">Cash</SelectItem>}
                {cashPaymentOptions.map((a) => (
                  <SelectItem key={a.id} value={a.name}>{a.name}</SelectItem>
                ))}
                {bankPaymentOptions.map((a) => (
                  <SelectItem key={a.id} value={a.name}>{a.name}</SelectItem>
                ))}
                <SelectItem value="Credit Card">Credit Card</SelectItem>
                <SelectItem value="Others">Others</SelectItem>
              </SelectContent>
            </Select>
            <Label>Amount Received</Label>
            <Input
              type="number"
              inputMode="decimal"
              value={payReceived}
              onChange={(e) => setPayReceived(e.target.value)}
            />
            {(() => {
              const r = parseFloat(payReceived);
              if (!Number.isFinite(r) || Math.abs(r - payInvoiceTotal) <= 0.005) {
                return <p className="text-[11px] text-muted-foreground -mt-1">Invoice total {peso(payInvoiceTotal)}. Change this only if a different amount arrived.</p>;
              }
              const diff = r - payInvoiceTotal;
              return (
                <>
                  <p className="text-[11px] text-amber-600 -mt-1">
                    {peso(Math.abs(diff))} {diff > 0 ? "above" : "below"} the {peso(payInvoiceTotal)} invoice. The account gets {peso(r)}; sales stay at {peso(payInvoiceTotal)}.
                  </p>
                  {/* Asked for here because this is the one moment anyone knows
                      the answer. Not required: a customer at the counter beats a
                      filled-in box, and it can be written on the invoice later. */}
                  <Label>{diff > 0 ? "What is the excess for?" : "Why is it short?"}</Label>
                  <Input
                    value={payVarianceNote}
                    onChange={(e) => setPayVarianceNote(e.target.value)}
                    placeholder={diff > 0 ? "e.g. settles an older balance, tip, rounding" : "e.g. agreed discount, partial payment"}
                  />
                  <p className="text-[11px] text-muted-foreground -mt-1">
                    Optional now — it can be filled in on the invoice afterwards.
                  </p>
                </>
              );
            })()}
            {!isCashMethod(payMethod) && (
              <>
                <Label>Reference Number</Label>
                <Input value={payReference} onChange={(e) => setPayReference(e.target.value)} placeholder="e.g. transaction ID" />
                <Label>
                  Reference Images (paste or upload)
                  {payRefFiles.length > 0 && ` \u00b7 ${payRefFiles.length} attached`}
                </Label>
                <div onPaste={handlePayPaste} className="border border-dashed rounded-md p-3 text-xs text-muted-foreground" tabIndex={0}>
                  <Input
                    type="file"
                    accept="image/*"
                    multiple
                    onChange={(e) => {
                      const picked = Array.from(e.target.files || []);
                      if (picked.length) setPayRefFiles((prev) => [...prev, ...picked]);
                      // Cleared so picking the same file again still fires a change.
                      e.target.value = "";
                    }}
                  />
                  <div className="mt-2">Or click here and paste (Ctrl/Cmd+V) an image. Add as many as you need.</div>
                  {payRefFiles.length > 0 && (
                    <div className="mt-2 flex flex-wrap gap-2">
                      {payRefFiles.map((file, i) => (
                        <div key={`${file.name}-${i}`} className="relative">
                          <img src={payRefPreviews[i]} alt={`Reference ${i + 1}`} className="h-20 w-20 rounded border object-cover" />
                          <Button
                            variant="secondary"
                            size="icon"
                            onClick={() => setPayRefFiles((prev) => prev.filter((_, at) => at !== i))}
                            className="absolute -right-1.5 -top-1.5 h-5 w-5 rounded-full shadow"
                            aria-label={`Remove reference ${i + 1}`}
                          >
                            <X className="h-3 w-3" />
                          </Button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </>
            )}
            <div className="flex justify-end gap-2 pt-2">
              <Button variant="outline" onClick={() => setPayDialog(null)}>Cancel</Button>
              <Button onClick={submitPayment} disabled={payUploading || markPaidMut.isPending}>{payUploading ? "Uploading..." : "Confirm Payment"}</Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {/* Bulk settle: one account for the whole batch. No reference field —
          a single reference number cannot describe several payments. */}
      <Dialog open={bulkPayOpen} onOpenChange={setBulkPayOpen}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>Mark {selectedIds.size} invoice{selectedIds.size === 1 ? "" : "s"} as Paid</DialogTitle>
          </DialogHeader>
          <div className="space-y-3">
            <Label>Payment Method</Label>
            <Select value={bulkPayMethod} onValueChange={setBulkPayMethod}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                {cashPaymentOptions.length === 0 && <SelectItem value="Cash">Cash</SelectItem>}
                {cashPaymentOptions.map((a) => (
                  <SelectItem key={a.id} value={a.name}>{a.name}</SelectItem>
                ))}
                {bankPaymentOptions.map((a) => (
                  <SelectItem key={a.id} value={a.name}>{a.name}</SelectItem>
                ))}
                <SelectItem value="Credit Card">Credit Card</SelectItem>
                <SelectItem value="Others">Others</SelectItem>
              </SelectContent>
            </Select>
            <p className="text-xs text-muted-foreground">
              Every selected invoice is recorded against this account.
            </p>
            <div className="flex justify-end gap-2 pt-2">
              <Button variant="outline" onClick={() => setBulkPayOpen(false)}>Cancel</Button>
              <Button
                disabled={bulkStatusMut.isPending}
                onClick={() => { setBulkPayOpen(false); bulkStatusMut.mutate("pay"); }}
              >
                Confirm Payment
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function invalidateCostQueries(qc: ReturnType<typeof useQueryClient>, invoiceId: string) {
  qc.invalidateQueries({ queryKey: ["invoice_item_financials", invoiceId] });
  qc.invalidateQueries({ queryKey: ["invoice_financial", invoiceId] });
  // Business Insights caches
  qc.invalidateQueries({ queryKey: ["bi_financials"] });
  qc.invalidateQueries({ queryKey: ["bi_invoice"] });
  qc.invalidateQueries({ queryKey: ["bi_online"] });
  qc.invalidateQueries({ queryKey: ["invoice_cost_history"] });
}

function SelectedInvoiceCostBulkEdit({
  selectedIds,
  invoices,
  onSuccess,
  trigger,
}: {
  selectedIds: string[];
  invoices: any[];
  onSuccess?: () => void;
  trigger?: ReactNode;
}) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<Record<string, string>>({});
  const [reason, setReason] = useState("");
  const [uniformCost, setUniformCost] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [saving, setSaving] = useState(false);

  const { data: fins = [], isFetching } = useQuery({
    queryKey: ["selected_invoice_costs", selectedIds],
    queryFn: async () => {
      if (selectedIds.length === 0) return [];
      const { data, error } = await (supabase as any)
        .from("invoice_item_financials")
        .select("*")
        .in("invoice_id", selectedIds)
        .order("invoice_id", { ascending: true });
      if (error) throw error;
      return (data || []) as any[];
    },
    enabled: open && selectedIds.length > 0,
  });

  const { data: lineNames = [] } = useQuery({
    queryKey: ["selected_invoice_cost_names", selectedIds],
    queryFn: async () => {
      if (selectedIds.length === 0) return [];
      const { data, error } = await (supabase as any)
        .from("invoice_items")
        .select("id,invoice_id,item_id,variation_id,item_name,items(name,sku),item_variations(name,sku)")
        .in("invoice_id", selectedIds);
      if (error) return [];
      return (data || []) as any[];
    },
    enabled: open && selectedIds.length > 0,
  });

  const invoiceById = useMemo(() => {
    const m = new Map<string, any>();
    for (const inv of invoices) m.set(inv.id, inv);
    return m;
  }, [invoices]);

  const lineNameByKey = useMemo(() => {
    const m = new Map<string, any>();
    for (const li of lineNames) m.set(`${li.invoice_id}::${li.item_id || ""}::${li.variation_id || ""}`, li);
    return m;
  }, [lineNames]);
  // Hand-typed lines share the same key (no item_id), so they have to be found
  // by the line id the cost row points at.
  const lineNameById = useMemo(() => {
    const m = new Map<string, any>();
    for (const li of lineNames) m.set(li.id, li);
    return m;
  }, [lineNames]);

  useEffect(() => {
    if (!open) return;
    const init: Record<string, string> = {};
    for (const f of fins) init[f.id] = f.cost_snapshot != null ? String(f.cost_snapshot) : "";
    setRows(init);
  }, [open, fins]);

  const openBulk = () => {
    setReason("");
    setUniformCost("");
    setConfirming(false);
    setOpen(true);
  };

  const applyUniform = () => {
    const n = parseFloat(uniformCost);
    if (!Number.isFinite(n) || n < 0) { toast.error("Enter a valid uniform cost"); return; }
    const next: Record<string, string> = {};
    for (const f of fins) next[f.id] = String(n);
    setRows(next);
  };

  const submitBulk = async () => {
    setSaving(true);
    let ok = 0, fail = 0;
    const touchedInvoiceIds = new Set<string>();
    for (const f of fins) {
      const raw = rows[f.id];
      if (raw === "" || raw == null) continue;
      const n = parseFloat(raw);
      if (!Number.isFinite(n) || n < 0) { fail++; continue; }
      const prev = f.cost_snapshot != null ? Number(f.cost_snapshot) : null;
      if (prev != null && Math.abs(prev - n) < 0.0001) continue;
      const { error } = await (supabase as any).rpc("set_invoice_item_cost", {
        _financial_id: f.id,
        _new_cost: n,
        _reason: reason || null,
      });
      if (error) {
        fail++;
        console.error("Selected invoice cost update failed", error);
      } else {
        ok++;
        touchedInvoiceIds.add(f.invoice_id);
      }
    }
    setSaving(false);
    if (ok > 0) toast.success(`Updated ${ok} line cost${ok === 1 ? "" : "s"}${fail ? ` (${fail} failed)` : ""}`);
    else if (fail > 0) toast.error(`All ${fail} updates failed`);
    else toast.info("No changes to apply");
    if (ok > 0) {
      setOpen(false);
      for (const invoiceId of touchedInvoiceIds) invalidateCostQueries(qc, invoiceId);
      qc.invalidateQueries({ queryKey: ["selected_invoice_costs"] });
      onSuccess?.();
    }
  };

  return (
    <>
      <span onClick={openBulk}>
        {trigger ?? (
          <Button variant="outline" size="sm" disabled={selectedIds.length === 0}>
            <Pencil className="h-4 w-4 mr-1" /> Bulk Edit Costs
          </Button>
        )}
      </span>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-w-2xl max-h-[85vh] overflow-y-auto">
          <DialogHeader><DialogTitle className="text-base">Bulk Edit Costs — {selectedIds.length} selected invoices</DialogTitle></DialogHeader>
          <div className="space-y-3 text-sm">
            <div className="rounded-md border border-amber-300 bg-amber-50 dark:bg-amber-950/30 p-2.5 text-xs text-amber-900 dark:text-amber-200">
              Cost edits are allowed for locked invoices. Invoice totals, selling prices, payment status, and inventory quantities will not change.
            </div>
            <div className="flex items-end gap-2">
              <div className="flex-1">
                <Label className="text-xs">Set same cost for all selected lines</Label>
                <Input type="number" step="0.01" value={uniformCost} onChange={e => setUniformCost(e.target.value)} className="h-9" placeholder="Optional" />
              </div>
              <Button size="sm" variant="outline" className="h-9" onClick={applyUniform} disabled={fins.length === 0}>Apply</Button>
            </div>
            <div className="rounded-md border divide-y">
              {isFetching ? (
                <div className="p-4 text-center text-xs text-muted-foreground">Loading line costs...</div>
              ) : fins.length === 0 ? (
                <div className="p-4 text-center text-xs text-muted-foreground">No cost records found for the selected invoices.</div>
              ) : fins.map((f: any) => {
                const inv = invoiceById.get(f.invoice_id);
                const li = lineNameById.get(f.invoice_item_id) ?? lineNameByKey.get(`${f.invoice_id}::${f.item_id || ""}::${f.variation_id || ""}`);
                const itemName = li?.item_variations?.name || li?.item_name || li?.items?.name || "Item";
                const sku = li?.item_variations?.sku || li?.items?.sku;
                return (
                  <div key={f.id} className="p-2 flex items-center gap-2">
                    <div className="flex-1 min-w-0">
                      <div className="text-xs font-medium truncate">{docNo(inv?.invoice_number) || "Invoice"} · {itemName}</div>
                      <div className="text-[10px] text-muted-foreground truncate">
                        {sku ? `${sku} · ` : ""}Qty {Number(f.quantity || 0)} · Prev {f.cost_snapshot != null ? peso(Number(f.cost_snapshot)) : "—"}
                      </div>
                    </div>
                    <Input
                      type="number"
                      step="0.01"
                      value={rows[f.id] ?? ""}
                      onChange={e => setRows(r => ({ ...r, [f.id]: e.target.value }))}
                      className="h-8 w-28 text-right text-xs numeric-field"
                      placeholder="Cost"
                    />
                  </div>
                );
              })}
            </div>
            <div>
              <Label className="text-xs">Reason (optional)</Label>
              <Textarea rows={2} value={reason} onChange={e => setReason(e.target.value)} className="resize-none" placeholder="e.g. supplier invoice correction" />
            </div>
            {!confirming ? (
              <div className="flex justify-end gap-2 pt-1">
                <Button variant="outline" size="sm" onClick={() => setOpen(false)}>Cancel</Button>
                <Button size="sm" onClick={() => setConfirming(true)} disabled={fins.length === 0}>Continue</Button>
              </div>
            ) : (
              <div className="rounded-md border border-amber-300 bg-amber-50 dark:bg-amber-950/30 p-2.5 text-xs text-amber-900 dark:text-amber-200 space-y-2">
                <p>Confirm cost-only update for selected line items. This recalculates Gross Profit and Business Insights only.</p>
                <div className="flex justify-end gap-2">
                  <Button variant="outline" size="sm" onClick={() => setConfirming(false)} disabled={saving}>Back</Button>
                  <Button size="sm" onClick={submitBulk} disabled={saving}>{saving ? "Saving..." : "Confirm Costs"}</Button>
                </div>
              </div>
            )}
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}

function InvoiceCostCell({ fin, invoiceId }: { fin: any; invoiceId: string }) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [val, setVal] = useState<string>(fin?.cost_snapshot != null ? String(fin.cost_snapshot) : "");
  const [reason, setReason] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [saving, setSaving] = useState(false);

  if (!fin) {
    return <span className="text-amber-600 dark:text-amber-400 text-xs">No line record</span>;
  }

  const openEdit = () => {
    setVal(fin.cost_snapshot != null ? String(fin.cost_snapshot) : "");
    setReason("");
    setConfirming(false);
    setOpen(true);
  };

  const submit = async () => {
    const n = parseFloat(val);
    if (!Number.isFinite(n) || n < 0) { toast.error("Enter a valid cost"); return; }
    setSaving(true);
    const { error } = await (supabase as any).rpc("set_invoice_item_cost", {
      _financial_id: fin.id,
      _new_cost: n,
      _reason: reason || null,
    });
    setSaving(false);
    if (error) { toast.error(error.message); return; }
    toast.success("Cost updated");
    setOpen(false);
    invalidateCostQueries(qc, invoiceId);
  };

  return (
    <>
      <button
        type="button"
        onClick={openEdit}
        className="inline-flex items-center gap-1 hover:text-foreground group"
        title="Click to edit cost (admin)"
      >
        {fin.cost_snapshot != null
          ? peso(Number(fin.cost_snapshot))
          : <span className="text-amber-600 dark:text-amber-400 text-xs">Cost not set</span>}
        <Pencil className="h-3 w-3 opacity-0 group-hover:opacity-100" />
      </button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-w-sm">
          <DialogHeader><DialogTitle className="text-base">Edit Line Cost</DialogTitle></DialogHeader>
          <div className="space-y-3 text-sm">
            <div>
              <Label className="text-xs">New Cost (per unit)</Label>
              <Input type="number" step="0.01" value={val} onChange={e => setVal(e.target.value)} className="h-9" autoFocus />
              {fin.cost_snapshot != null && (
                <p className="text-[11px] text-muted-foreground mt-1">Previous: {peso(Number(fin.cost_snapshot))}</p>
              )}
            </div>
            <div>
              <Label className="text-xs">Reason (optional)</Label>
              <Textarea rows={2} value={reason} onChange={e => setReason(e.target.value)} placeholder="e.g. supplier invoice correction" className="resize-none" />
            </div>
            {!confirming ? (
              <div className="flex justify-end gap-2 pt-1">
                <Button variant="outline" size="sm" onClick={() => setOpen(false)}>Cancel</Button>
                <Button size="sm" onClick={() => setConfirming(true)}>Continue</Button>
              </div>
            ) : (
              <div className="rounded-md border border-amber-300 bg-amber-50 dark:bg-amber-950/30 p-2.5 text-xs text-amber-900 dark:text-amber-200 space-y-2">
                <p>Updating costs will recalculate Gross Profit and Business Insights. Invoice totals and payments will remain unchanged.</p>
                <div className="flex justify-end gap-2">
                  <Button variant="outline" size="sm" onClick={() => setConfirming(false)} disabled={saving}>Back</Button>
                  <Button size="sm" onClick={submit} disabled={saving}>{saving ? "Saving..." : "Confirm"}</Button>
                </div>
              </div>
            )}
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}

export function InvoiceCostTools({ invoiceId, fins, invoiceNumber }: { invoiceId: string; fins: any[]; invoiceNumber?: string }) {
  const qc = useQueryClient();
  const [bulkOpen, setBulkOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [rows, setRows] = useState<Record<string, string>>({});
  const [reason, setReason] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [saving, setSaving] = useState(false);
  const [uniformCost, setUniformCost] = useState("");

  const openBulk = () => {
    const init: Record<string, string> = {};
    for (const f of fins) init[f.id] = f.cost_snapshot != null ? String(f.cost_snapshot) : "";
    setRows(init);
    setReason("");
    setUniformCost("");
    setConfirming(false);
    setBulkOpen(true);
  };

  const applyUniform = () => {
    const n = parseFloat(uniformCost);
    if (!Number.isFinite(n) || n < 0) { toast.error("Enter a valid uniform cost"); return; }
    const next: Record<string, string> = {};
    for (const f of fins) next[f.id] = String(n);
    setRows(next);
  };

  const submitBulk = async () => {
    setSaving(true);
    let ok = 0, fail = 0;
    for (const f of fins) {
      const raw = rows[f.id];
      if (raw === "" || raw == null) continue;
      const n = parseFloat(raw);
      if (!Number.isFinite(n) || n < 0) { fail++; continue; }
      const prev = f.cost_snapshot != null ? Number(f.cost_snapshot) : null;
      if (prev != null && Math.abs(prev - n) < 0.0001) continue;
      const { error } = await (supabase as any).rpc("set_invoice_item_cost", {
        _financial_id: f.id,
        _new_cost: n,
        _reason: reason || null,
      });
      if (error) { fail++; console.error(error); } else { ok++; }
    }
    setSaving(false);
    if (ok > 0) toast.success(`Updated ${ok} line${ok === 1 ? "" : "s"}${fail ? ` (${fail} failed)` : ""}`);
    else if (fail > 0) toast.error(`All ${fail} updates failed`);
    else toast.info("No changes to apply");
    if (ok > 0) {
      setBulkOpen(false);
      invalidateCostQueries(qc, invoiceId);
    }
  };

  const { data: history = [] } = useQuery({
    queryKey: ["invoice_cost_history", invoiceId],
    queryFn: async () => {
      const { data, error } = await (supabase as any)
        .from("invoice_item_cost_history")
        .select("*")
        .eq("invoice_id", invoiceId)
        .order("created_at", { ascending: false });
      if (error) throw error;
      return data as any[];
    },
    enabled: historyOpen,
  });

  return (
    <div className="flex flex-wrap gap-2 mt-3">
      <Button size="sm" variant="outline" className="h-8" onClick={openBulk} disabled={fins.length === 0}>
        <Pencil className="h-3.5 w-3.5 mr-1" /> Bulk Edit Costs
      </Button>
      <Button size="sm" variant="ghost" className="h-8" onClick={() => setHistoryOpen(true)}>
        Cost History
      </Button>

      <Dialog open={bulkOpen} onOpenChange={setBulkOpen}>
        <DialogContent className="max-w-lg max-h-[85vh] overflow-y-auto">
          <DialogHeader><DialogTitle className="text-base">Bulk Edit Line Costs {invoiceNumber ? `— ${invoiceNumber}` : ""}</DialogTitle></DialogHeader>
          <div className="space-y-3 text-sm">
            <div className="flex items-end gap-2">
              <div className="flex-1">
                <Label className="text-xs">Set same cost for all lines</Label>
                <Input type="number" step="0.01" value={uniformCost} onChange={e => setUniformCost(e.target.value)} className="h-9" placeholder="Optional" />
              </div>
              <Button size="sm" variant="outline" className="h-9" onClick={applyUniform}>Apply</Button>
            </div>
            <div className="rounded-md border divide-y">
              {fins.map((f: any) => (
                <div key={f.id} className="p-2 flex items-center gap-2">
                  <div className="flex-1 min-w-0">
                    <div className="text-xs font-medium truncate">{f.item_variations?.name || f.items?.name || "Item"}</div>
                    <div className="text-[10px] text-muted-foreground">
                      Qty {Number(f.quantity || 0)} · Prev {f.cost_snapshot != null ? peso(Number(f.cost_snapshot)) : "—"}
                    </div>
                  </div>
                  <Input
                    type="number"
                    step="0.01"
                    value={rows[f.id] ?? ""}
                    onChange={e => setRows(r => ({ ...r, [f.id]: e.target.value }))}
                    className="h-8 w-28 text-right text-xs numeric-field"
                    placeholder="Cost"
                  />
                </div>
              ))}
            </div>
            <div>
              <Label className="text-xs">Reason (optional)</Label>
              <Textarea rows={2} value={reason} onChange={e => setReason(e.target.value)} className="resize-none" />
            </div>
            {!confirming ? (
              <div className="flex justify-end gap-2 pt-1">
                <Button variant="outline" size="sm" onClick={() => setBulkOpen(false)}>Cancel</Button>
                <Button size="sm" onClick={() => setConfirming(true)}>Continue</Button>
              </div>
            ) : (
              <div className="rounded-md border border-amber-300 bg-amber-50 dark:bg-amber-950/30 p-2.5 text-xs text-amber-900 dark:text-amber-200 space-y-2">
                <p>Updating costs will recalculate Gross Profit and Business Insights. Invoice totals and payments will remain unchanged.</p>
                <div className="flex justify-end gap-2">
                  <Button variant="outline" size="sm" onClick={() => setConfirming(false)} disabled={saving}>Back</Button>
                  <Button size="sm" onClick={submitBulk} disabled={saving}>{saving ? "Saving..." : "Confirm All"}</Button>
                </div>
              </div>
            )}
          </div>
        </DialogContent>
      </Dialog>

      <Dialog open={historyOpen} onOpenChange={setHistoryOpen}>
        <DialogContent className="max-w-2xl max-h-[85vh] overflow-y-auto">
          <DialogHeader><DialogTitle className="text-base">Cost Change History {invoiceNumber ? `— ${invoiceNumber}` : ""}</DialogTitle></DialogHeader>
          {history.length === 0 ? (
            <p className="text-sm text-muted-foreground py-6 text-center">No cost changes recorded.</p>
          ) : (
            <div className="data-table-wrapper">
              <Table>
                <TableHeader><TableRow>
                  <TableHead className="text-xs">When</TableHead>
                  <TableHead className="text-xs">Item</TableHead>
                  <TableHead className="text-xs text-right">Previous</TableHead>
                  <TableHead className="text-xs text-right">New</TableHead>
                  <TableHead className="text-xs">User</TableHead>
                  <TableHead className="text-xs">Reason</TableHead>
                </TableRow></TableHeader>
                <TableBody>
                  {history.map((h: any) => (
                    <TableRow key={h.id}>
                      <TableCell className="text-xs whitespace-nowrap">{format(new Date(h.created_at), "MMM d, yyyy HH:mm")}</TableCell>
                      <TableCell className="text-xs">{h.item_name || "—"}</TableCell>
                      <TableCell className="text-xs text-right tabular-nums">{h.previous_cost != null ? peso(Number(h.previous_cost)) : "—"}</TableCell>
                      <TableCell className="text-xs text-right tabular-nums font-medium">{peso(Number(h.new_cost))}</TableCell>
                      <TableCell className="text-xs">{h.changed_by_email || "—"}</TableCell>
                      <TableCell className="text-xs text-muted-foreground">{h.reason || "—"}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}

