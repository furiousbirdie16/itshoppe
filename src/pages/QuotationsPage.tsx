import { Fragment, useState, useMemo, useEffect } from "react";
import { ExpandToggle, toggleInSet } from "@/components/ExpandToggle";
import { QuotationLinesExpanded } from "@/components/DocumentLinesExpanded";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { getQuotations, createQuotation, updateQuotation, deleteQuotation, getCustomers, getItems, getItemsWithStock, createQuotationItems, deleteQuotationItems, getQuotationItems, convertQuotationToInvoice, generateQuotationNumber, getSalesAgents, createSalesAgent, revertQuotation, getLastSalesAgentForCustomer, freshDocumentRow, getItemVariations } from "@/lib/api";
import { parseQty, parsePrice, needsWholeQty, wholeQtyError } from "@/lib/line-quantity";
import { peso } from "@/lib/currency";
import { getQuotationLineCosts, summariseQuotationCost, type CostLine } from "@/lib/quotation-cost";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { Checkbox } from "@/components/ui/checkbox";

import { StatusBadge } from "@/components/StatusBadge";
import { Plus, Trash2, ArrowUp, ArrowDown, Eye, ArrowRight, FileText, FileDown, Pencil, Filter, Undo2, Lock, BookOpen, AlertTriangle, Search } from "lucide-react";
import { searchMatches } from "@/lib/search";
import { QuotationMobileCard } from "@/components/QuotationMobileCard";
import { isQuotationLocked, QUOTATION_LOCK_MESSAGE } from "@/lib/permissions";
import ExportButton from "@/components/ExportButton";
import { ItemSearch } from "@/components/ItemSearch";
import { PriceListPickerDialog, type PriceListPick } from "@/components/PriceListPickerDialog";
import { priceSourceClass, priceSourceLabel, type PriceSource } from "@/lib/price-source";
import { moveItem } from "@/lib/reorder";
import { useDragReorder } from "@/hooks/use-drag-reorder";
import { DragHandle } from "@/components/DragHandle";
import { useLineAdder } from "@/hooks/use-line-adder";
import { cn } from "@/lib/utils";
import { CustomerSearchWithCreate } from "@/components/CustomerSearchWithCreate";
import { toast } from "sonner";
import { useNavigate } from "react-router-dom";
import { DocumentPreview } from "@/components/DocumentPreview";
import type { DocumentData } from "@/lib/pdf";
import { format, addDays, parseISO } from "date-fns";

const todayISO = () => format(new Date(), "yyyy-MM-dd");
import { checkStoreStock } from "@/lib/stockCheck";
import { StockShortageDialog, type ShortageNotice } from "@/components/StockShortageDialog";
import { CustomerPriceHint } from "@/components/CustomerPriceHint";
import { useRepriceLine, isAutoPriced } from "@/hooks/use-line-pricing";
import type { ListPrices } from "@/lib/start-price";
import { useAuth } from "@/contexts/AuthContext";
import { DateField } from "@/components/DateField";
import { BulkEditDialog, type BulkField } from "@/components/BulkEditDialog";
import { useSort } from "@/hooks/use-sort";
import { SortableHeader } from "@/components/SortableHeader";
import { FilterCombobox } from "@/components/FilterCombobox";
import { useBranch } from "@/contexts/BranchContext";
import { BranchScope } from "@/components/BranchScope";
import { docNo } from "@/lib/doc-number";
import { DateRangeFilter } from "@/components/DateRangeFilter";
import { DiscountInput } from "@/components/DiscountInput";
import { discountColumns, discountText, loadDiscount, netPrice, parseDiscount, type DiscountMode } from "@/lib/line-discount";

interface LineItem {
  item_id: string; item_name: string; quantity: string; unit_price: string; variation_id: string | null;
  /** A price list product's name and prices, for lines added from a list. */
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

const priceAsString = (p: number | null): string => (p == null ? "" : String(p));

export default function QuotationsPage() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const { role } = useAuth();
  const isAdmin = role === "admin";
  const { activeBranchId, branches } = useBranch();
  const [createOpen, setCreateOpen] = useState(false);
  const [editId, setEditId] = useState<string | null>(null);
  const [viewQ, setViewQ] = useState<string | null>(null);
  const [previewData, setPreviewData] = useState<DocumentData | null>(null);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [form, setForm] = useState({ customer_id: "", quotation_date: todayISO(), notes: "", valid_until: "", sales_agent: "", payment_terms: "", payment_due_date: "", branch_id: "" });
  const [agentAutoFilled, setAgentAutoFilled] = useState(false);
  const handleCustomerChange = async (v: string) => {
    setForm((f) => ({ ...f, customer_id: v }));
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
  const [deleteConfirm, setDeleteConfirm] = useState<string | null>(null);
  const [bulkDeleteConfirm, setBulkDeleteConfirm] = useState(false);

  // Filters
  const [filterDateFrom, setFilterDateFrom] = useState("");
  const [filterDateTo, setFilterDateTo] = useState("");
  const [filterCustomer, setFilterCustomer] = useState("all");
  const [filterAgent, setFilterAgent] = useState("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [quickFilter, setQuickFilter] = useState<"all" | "draft" | "sent" | "accepted" | "rejected">("all");
  const [showFilters, setShowFilters] = useState(false);

  const { data: quotations = [] } = useQuery({ queryKey: ["quotations", activeBranchId], queryFn: () => getQuotations(activeBranchId) });
  const { data: customers = [] } = useQuery({ queryKey: ["customers"], queryFn: getCustomers });
  // Stock shown in the picker must come from item_branch_stock, not items.quantity.
  // The branch this quotation is for: the one picked in the form, else the
  // page's. Asking in the form means a half-typed quotation is never lost to a
  // toolbar the user forgot to set first.
  const quotationBranchId = form.branch_id || activeBranchId;
  // Stock in the item picker follows the quotation's branch, not the toolbar.
  const { data: items = [] } = useQuery({ queryKey: ["items-with-stock", quotationBranchId], queryFn: () => getItemsWithStock(quotationBranchId) });
  // Which lines are cut by the metre, and so may take a decimal quantity; and a
  // variation's standard price.
  const { data: allVariations = [] } = useQuery({ queryKey: ["item_variations"], queryFn: () => getItemVariations(), staleTime: 30_000 });
  // Fills in a line's price: the customer's previous price, else the price list, else the standard price.
  const repriceLine = useRepriceLine<LineItem>({
    setLines, customerId: form.customer_id, customers, items, variations: allVariations, toField: priceAsString,
  });
  const { data: qItems = [] } = useQuery({ queryKey: ["quotation_items", viewQ], queryFn: () => getQuotationItems(viewQ!), enabled: !!viewQ });
  // Admins see each line's cost at the quotation's branch, to judge profit and
  // how much discount there is room for. Never fetched for staff.
  const viewBranchId = (quotations.find((x: any) => x.id === viewQ) as any)?.branch_id ?? activeBranchId ?? null;
  const costLines: CostLine[] = qItems.map((qi: any) => ({ id: qi.id, item_id: qi.item_id ?? null, variation_id: qi.variation_id ?? null, quantity: Number(qi.quantity) || 0, unit_price: Number(qi.unit_price) || 0 }));
  const { data: lineCosts } = useQuery({
    queryKey: ["quotation_items", viewQ, "costs", viewBranchId, costLines.map((l) => `${l.id}:${l.item_id}:${l.variation_id}`).join(",")],
    queryFn: () => getQuotationLineCosts(costLines, viewBranchId),
    enabled: isAdmin && !!viewQ && costLines.length > 0,
  });
  const costSummary = isAdmin && lineCosts ? summariseQuotationCost(costLines, lineCosts) : null;
  const { data: salesAgents = [] } = useQuery({ queryKey: ["sales_agents"], queryFn: getSalesAgents });
  const [newAgentName, setNewAgentName] = useState("");
  const [addingAgent, setAddingAgent] = useState(false);

  const addAgentMut = useMutation({
    mutationFn: (name: string) => createSalesAgent(name),
    onSuccess: (data: any) => {
      queryClient.invalidateQueries({ queryKey: ["sales_agents"] });
      setForm({ ...form, sales_agent: data.name });
      setNewAgentName("");
      setAddingAgent(false);
      toast.success("Sales agent added");
    },
    onError: (e: any) => toast.error(e.message),
  });

  // Derive unique sales agents for filter dropdown (from DB table)
  const uniqueAgents = useMemo(() => {
    return salesAgents.map((a: any) => a.name).sort();
  }, [salesAgents]);

  // Compute due date for a quotation
  const getDueDate = (q: any): string | null => {
    if (q.payment_due_date) return q.payment_due_date;
    if (q.payment_terms && q.quotation_date) {
      return format(addDays(parseISO(q.quotation_date), q.payment_terms), "yyyy-MM-dd");
    }
    return null; // no terms = due immediately
  };

  // Date + search base, used to derive available customer/agent options.
  // Searches the same fields the invoice list does.
  const dateFiltered = useMemo(() => {
    const q = searchQuery.trim();
    return quotations.filter((row: any) => {
      if (filterDateFrom && row.quotation_date < filterDateFrom) return false;
      if (filterDateTo && row.quotation_date > filterDateTo) return false;
      if (q && !searchMatches(q, row.quotation_number, docNo(row.quotation_number), row.customers?.name, row.sales_agent, row.notes)) return false;
      return true;
    });
  }, [quotations, filterDateFrom, filterDateTo, searchQuery]);

  // Available customers: those that exist in records matching every other active filter
  const availableCustomers = useMemo(() => {
    const ids = new Set<string>();
    for (const q of dateFiltered) {
      if (filterAgent !== "all" && (q.sales_agent || "") !== filterAgent) continue;
      if (q.customer_id) ids.add(q.customer_id);
    }
    return customers.filter((c: any) => ids.has(c.id));
  }, [dateFiltered, customers, filterAgent]);

  // Available agents: those that exist in records matching every other active filter
  const availableAgents = useMemo(() => {
    const names = new Set<string>();
    for (const q of dateFiltered) {
      if (filterCustomer !== "all" && q.customer_id !== filterCustomer) continue;
      if (q.sales_agent) names.add(q.sales_agent);
    }
    return Array.from(names).sort();
  }, [dateFiltered, filterCustomer]);

  // Apply filters
  const filtered = useMemo(() => {
    return dateFiltered.filter((q: any) => {
      if (filterCustomer !== "all" && q.customer_id !== filterCustomer) return false;
      if (filterAgent !== "all" && (q.sales_agent || "") !== filterAgent) return false;
      return true;
    });
  }, [dateFiltered, filterCustomer, filterAgent]);

  // Status tabs, as on Invoices. Counts follow every other filter.
  const quickFiltered = useMemo(
    () => (quickFilter === "all" ? filtered : filtered.filter((q: any) => q.status === quickFilter)),
    [filtered, quickFilter],
  );
  const statusCounts = useMemo(() => {
    const c: Record<string, number> = { draft: 0, sent: 0, accepted: 0, rejected: 0 };
    for (const q of filtered as any[]) if (q.status in c) c[q.status]++;
    return c;
  }, [filtered]);

  const { sort, toggle, sorted: sortedAll } = useSort<any>(quickFiltered, {
    quotation_number: (r) => r.quotation_number,
    customer: (r) => r.customers?.name || "",
    sales_agent: (r) => r.sales_agent || "",
    quotation_date: (r) => r.quotation_date,
    status: (r) => r.status,
    total_amount: (r) => Number(r.total_amount),
  });

  // A page at a time. The new-quotation form keeps its state on this page, so
  // every keystroke in it re-renders whatever rows are on screen.
  const PAGE = 50;
  const [visibleCount, setVisibleCount] = useState(PAGE);
  useEffect(() => {
    setVisibleCount(PAGE);
  }, [searchQuery, quickFilter, filterDateFrom, filterDateTo, filterCustomer, filterAgent, activeBranchId]);
  const sortedQuotations = useMemo(() => sortedAll.slice(0, visibleCount), [sortedAll, visibleCount]);
  const hiddenCount = sortedAll.length - sortedQuotations.length;


  const toggleAll = () => {
    if (selectedIds.size === quickFiltered.length) setSelectedIds(new Set());
    else setSelectedIds(new Set(quickFiltered.map((q: any) => q.id)));
  };
  const toggleOne = (id: string) => {
    const next = new Set(selectedIds);
    if (next.has(id)) next.delete(id); else next.add(id);
    setSelectedIds(next);
  };

  const bulkDeleteMut = useMutation({
    mutationFn: async () => { for (const id of selectedIds) await deleteQuotation(id); },
    onSuccess: () => { queryClient.invalidateQueries({ queryKey: ["quotations"] }); setSelectedIds(new Set()); toast.success(`Deleted ${selectedIds.size} quotations`); },
  });

  // The price each unit is sold at, after the line's discount.
  const lineNet = (l: LineItem) => netPrice(parsePrice(l.unit_price), l.discount ?? "", l.discountMode ?? "pct");
  const lineTotal = (l: LineItem) => parseQty(l.quantity) * lineNet(l);
  const lineRow = (l: LineItem) => ({
    unit_price: lineNet(l),
    ...discountColumns(parsePrice(l.unit_price), l.discount ?? "", l.discountMode ?? "pct"),
  });

  const openPreview = async (listed: any) => {
    // Read the saved copy: the list may still hold the one from before an edit.
    const q = await freshDocumentRow("quotations", listed);
    const lineItems = await getQuotationItems(q.id);
    const dueDate = getDueDate(q);
    setPreviewData({
      type: "quotation",
      number: docNo(q.quotation_number),
      date: q.quotation_date,
      status: q.status,
      notes: q.notes,
      recipientLabel: "Customer",
      recipientName: q.customers?.name || "—",
      recipientContact: q.customers?.contact_person,
      recipientEmail: q.customers?.email,
      recipientPhone: q.customers?.phone,
      recipientAddress: q.customers?.address,
      preparedBy: q.sales_agent || undefined,
      extraFields: [
        ...(q.valid_until ? [{ label: "Valid Until", value: q.valid_until }] : []),
        ...(q.sales_agent ? [{ label: "Sales Agent", value: q.sales_agent }] : []),
        ...(q.payment_terms ? [{ label: "Payment Terms", value: `${q.payment_terms} days` }] : []),
        ...(dueDate ? [{ label: "Payment Due", value: dueDate }] : []),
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
      totalAmount: Number(q.total_amount),
    });
    setPreviewOpen(true);
  };

  const openEdit = async (q: any) => {
    // An admin edits through the lock; the database allows it for them too.
    if (isQuotationLocked(q.status) && !isAdmin) {
      toast.error(QUOTATION_LOCK_MESSAGE);
      return;
    }
    if (isQuotationLocked(q.status)) {
      toast.warning("This quotation has been accepted. Editing it changes what the customer agreed to.");
    }
    const lineItems = await getQuotationItems(q.id);
    setForm({
      customer_id: q.customer_id || "",
      quotation_date: q.quotation_date || todayISO(),
      notes: q.notes || "",
      valid_until: q.valid_until || "",
      sales_agent: q.sales_agent || "",
      payment_terms: q.payment_terms != null ? String(q.payment_terms) : "",
      payment_due_date: q.payment_due_date || "",
      branch_id: (q as any).branch_id || "",
    });
    setLines(
      lineItems.length > 0
        ? lineItems.map((li: any) => ({
            item_id: li.item_id || "",
            item_name: li.item_name || li.items?.name || "",
            quantity: String(li.quantity),
            ...(() => {
              const d = loadDiscount(li);
              return {
                unit_price: d.price > 0 ? String(d.price) : "",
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
    setEditId(q.id);
    setCreateOpen(true);
  };

  const buildPayload = () => {
    const total = lines.reduce((s, l) => s + lineTotal(l), 0);
    const paymentTerms = form.payment_terms ? parseInt(form.payment_terms) : null;
    let paymentDueDate = form.payment_due_date || null;
    // Auto-calculate due date from terms if not manually set
    if (!paymentDueDate && paymentTerms && form.valid_until) {
      // We'll use quotation_date (today for new) to compute
    }
    return {
      customer_id: form.customer_id || null,
      quotation_date: form.quotation_date || todayISO(),
      notes: form.notes,
      valid_until: form.valid_until || null,
      total_amount: total,
      sales_agent: form.sales_agent,
      payment_terms: paymentTerms,
      payment_due_date: paymentDueDate,
    } as any;
  };

  const validateLines = () => {
    const saved = lines.filter(l => l.item_id || l.item_name);
    if (saved.length === 0) throw new Error("Add at least one item");
    for (const l of saved) {
      const name = l.item_name || "Item";
      const q = parseQty(l.quantity);
      if (!q || q <= 0) throw new Error(`"${name}" must have a quantity greater than 0`);
      // Checked here too, so a quote never turns into an invoice that cannot be saved.
      const whole = wholeQtyError(name, q, needsWholeQty(l, allVariations as any[]));
      if (whole) throw new Error(whole);
      const disc = parseDiscount(l.discount ?? "", l.discountMode ?? "pct", parsePrice(l.unit_price));
      if (disc.error) throw new Error(`"${name}": ${disc.error}`);
    }
    return saved;
  };

  const hasMissingPrice = lines.some(l => (l.item_id || l.item_name) && parsePrice(l.unit_price) <= 0);

  const createMut = useMutation({
    mutationFn: async () => {
      const saved = validateLines();
      const total = lines.reduce((s, l) => s + lineTotal(l), 0);
      const payload = buildPayload();
      payload.quotation_number = await generateQuotationNumber();
      payload.total_amount = total;
      if (!quotationBranchId) throw new Error("Pick which branch this quotation is for.");
      payload.branch_id = quotationBranchId;
      const q = await createQuotation(payload);
      await createQuotationItems(saved.map(l => ({ quotation_id: q.id, item_id: l.item_id || null, item_name: l.item_name || null, quantity: parseQty(l.quantity), ...lineRow(l), variation_id: l.variation_id || null })));
    },
    onSuccess: () => { queryClient.invalidateQueries({ queryKey: ["quotations"] }); setCreateOpen(false); toast.success("Quotation created"); resetForm(); },
    onError: (e: any) => toast.error(e.message),
  });

  const editMut = useMutation({
    mutationFn: async () => {
      if (!editId) return;
      const saved = validateLines();
      const payload = buildPayload();
      payload.total_amount = lines.reduce((s, l) => s + lineTotal(l), 0);
      await updateQuotation(editId, payload);
      await deleteQuotationItems(editId);
      await createQuotationItems(saved.map(l => ({ quotation_id: editId, item_id: l.item_id || null, item_name: l.item_name || null, quantity: parseQty(l.quantity), ...lineRow(l), variation_id: l.variation_id || null })));
    },
    onSuccess: () => { queryClient.invalidateQueries({ queryKey: ["quotations"] }); setCreateOpen(false); setEditId(null); toast.success("Quotation updated"); resetForm(); },
    onError: (e: any) => toast.error(e.message),
  });

  const deleteMut = useMutation({
    mutationFn: deleteQuotation,
    onSuccess: () => { queryClient.invalidateQueries({ queryKey: ["quotations"] }); toast.success("Deleted"); },
  });

  const [shortageNotice, setShortageNotice] = useState<ShortageNotice | null>(null);

  /**
   * A quotation may promise what is not in stock; an invoice may not. So
   * converting checks the branch's store and warehouse, and stops if any
   * product is lacking.
   */
  const convertIfStocked = async (q: any) => {
    try {
      const qi = await getQuotationItems(q.id);
      const shortages = await checkStoreStock(
        qi.map((l: any) => ({ item_id: l.item_id || null, variation_id: l.variation_id || null, quantity: Number(l.quantity || 0) })),
        q.branch_id ?? activeBranchId ?? null,
        { includeWarehouse: true },
      );
      if (shortages.length > 0) {
        setShortageNotice({
          title: "Not enough stock to invoice",
          description: `${docNo(q.quotation_number) || "This quotation"} can't be turned into an invoice: ${shortages.length === 1 ? "1 product is" : `${shortages.length} products are`} lacking. Restock first, or edit the quotation to the quantity available.`,
          shortages,
        });
        return;
      }
      convertMut.mutate(q.id);
    } catch (e: any) {
      toast.error(`Could not check stock: ${e?.message || "try again"}`);
    }
  };

  const convertMut = useMutation({
    mutationFn: convertQuotationToInvoice,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["quotations"] });
      queryClient.invalidateQueries({ queryKey: ["invoices"] });
      toast.success("Converted to invoice");
      navigate("/invoices");
    },
    onError: (e: any) => toast.error(e.message),
  });

  const revertQuotationMut = useMutation({
    mutationFn: revertQuotation,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["quotations"] });
      toast.success("Quotation reverted to draft");
    },
    onError: (e: any) => toast.error(e.message),
  });

  const anySelectedLocked = useMemo(() => {
    return Array.from(selectedIds).some((id) => {
      const q: any = quotations.find((x: any) => x.id === id);
      return q && isQuotationLocked(q.status) && !isAdmin;
    });
  }, [selectedIds, quotations]);

  const resetForm = () => { setForm({ customer_id: "", quotation_date: todayISO(), notes: "", valid_until: "", sales_agent: "", payment_terms: "", payment_due_date: "", branch_id: "" }); setLines([{ item_id: "", item_name: "", quantity: "", unit_price: "", variation_id: null }]); setEditId(null); setAgentAutoFilled(false); };
  const addLine = () => setLines([...lines, { item_id: "", item_name: "", quantity: "", unit_price: "", variation_id: null }]);
  const lineAdder = useLineAdder(addLine);
  // A model from a supplier price list goes in as a typed-in line, filling an
  // empty last line rather than leaving a blank one above it.
  const [priceListOpen, setPriceListOpen] = useState(false);
  const addFromPriceList = (pick: PriceListPick) => {
    // A product linked to inventory goes in as that item, so invoicing it moves stock.
    // Its price is looked up the same way as any other line's.
    const line: LineItem = { item_id: pick.itemId ?? "", item_name: pick.name, quantity: "1", unit_price: "", variation_id: null, model: pick.model, list: pick.list };
    const last = lines[lines.length - 1];
    const next = last && !last.item_id && !last.item_name ? [...lines.slice(0, -1), line] : [...lines, line];
    setLines(next);
    repriceLine(next.length - 1, line);
  };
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

  const handleClose = () => { setCreateOpen(false); setEditId(null); resetForm(); };
  const clearFilters = () => { setFilterDateFrom(""); setFilterDateTo(""); setFilterCustomer("all"); setFilterAgent("all"); };


  /**
   * Row actions for one quotation. Defined once so the desktop table and the
   * mobile card cannot drift apart.
   */
  const renderQuotationActions = (q: any) => {
    const locked = isQuotationLocked(q.status);
    // The padlock still shows the true state; what an admin may do with it is
    // a separate question.
    const blocked = locked && !isAdmin;
    return (
      <>
        <Button variant="ghost" size="icon" onClick={() => openPreview(q)} title="Preview & Download PDF" className="h-7 w-7 rounded-md text-muted-foreground hover:text-foreground"><FileDown className="h-3.5 w-3.5" /></Button>
        {!blocked && (
          <Button variant="ghost" size="icon" onClick={() => openEdit(q)} title={locked ? "Accepted — edit anyway" : "Edit"} className="h-7 w-7 rounded-md text-muted-foreground hover:text-foreground"><Pencil className={`h-3.5 w-3.5 ${locked ? "text-amber-500" : ""}`} /></Button>
        )}
        <Button variant="ghost" size="icon" onClick={() => setViewQ(q.id)} title="View" className="h-7 w-7 rounded-md text-muted-foreground hover:text-foreground"><Eye className="h-3.5 w-3.5" /></Button>
        {q.status === "draft" && (
          <Button variant="ghost" size="icon" onClick={() => convertIfStocked(q)} disabled={convertMut.isPending} title="Convert to Invoice" className="h-7 w-7 rounded-md text-muted-foreground hover:text-foreground"><ArrowRight className="h-3.5 w-3.5 text-primary" /></Button>
        )}
        {locked && (
          <Button variant="ghost" size="icon" onClick={() => revertQuotationMut.mutate(q.id)} title="Revert Quotation (unlock)" className="h-7 w-7 rounded-md text-muted-foreground hover:text-foreground"><Undo2 className="h-3.5 w-3.5 text-amber-500" /></Button>
        )}
        {!blocked && (
          <Button variant="ghost" size="icon" onClick={() => setDeleteConfirm(q.id)} title="Delete" className="h-7 w-7 rounded-md text-muted-foreground hover:text-destructive hover:bg-destructive/10"><Trash2 className="h-3.5 w-3.5" /></Button>
        )}
      </>
    );
  };

  return (
    <div className="space-y-6">
      <StockShortageDialog notice={shortageNotice} onClose={() => setShortageNotice(null)} />
      <div className="page-toolbar">
        <div className="page-header mb-0">
          <h1 className="page-title">Quotations</h1>
          <p className="page-description"><BranchScope /> · {filtered.length} quotation{filtered.length !== 1 ? "s" : ""}{filtered.length !== quotations.length ? ` (filtered from ${quotations.length})` : ""}</p>
        </div>
        <div className="toolbar-actions">
          {selectedIds.size > 0 && (
            <>
              {anySelectedLocked ? (
                <span className="inline-flex items-center gap-1 text-xs text-amber-600 px-2">
                  <Lock className="h-3.5 w-3.5" /> Selection contains accepted quotations — bulk actions disabled
                </span>
              ) : (
                <>
                  <BulkEditDialog
                    selectedIds={Array.from(selectedIds)}
                    entityLabel="quotations"
                    fields={[
                      { key: "status", label: "Status", type: "select", options: [
                        { value: "draft", label: "Draft" },
                        { value: "sent", label: "Sent" },
                        { value: "accepted", label: "Accepted" },
                        { value: "rejected", label: "Rejected" },
                      ]},
                      { key: "sales_agent", label: "Sales Agent", type: "select", options: salesAgents.map((a: any) => ({ value: a.name, label: a.name })) },
                      { key: "valid_until", label: "Valid Until", type: "date" },
                      { key: "payment_terms", label: "Payment Terms (days)", type: "number", transform: v => parseInt(v) || null },
                      { key: "notes", label: "Notes", type: "textarea" },
                    ] as BulkField[]}
                    updateOne={async (id, patch) => { await updateQuotation(id, patch as any); }}
                    onSuccess={() => { queryClient.invalidateQueries({ queryKey: ["quotations"] }); setSelectedIds(new Set()); }}
                  />
                  <Button variant="destructive" size="sm" onClick={() => setBulkDeleteConfirm(true)} disabled={bulkDeleteMut.isPending}>
                    <Trash2 className="h-4 w-4 mr-1" /> Delete {selectedIds.size} selected
                  </Button>
                </>
              )}
            </>
          )}
          <div className="relative">
            <Search className="h-3.5 w-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search quotation #, customer, agent..."
              className="h-9 pl-8 text-sm w-[260px]"
            />
          </div>
          <Button variant="outline" size="sm" onClick={() => setShowFilters(!showFilters)} className="rounded-lg h-9 px-3 text-sm">
            <Filter className="h-4 w-4 mr-1.5" /> Filters
          </Button>
          <ExportButton
            data={filtered}
            columns={{
              "Quotation #": (r: any) => docNo(r.quotation_number),
              "Date": (r: any) => r.quotation_date,
              "Customer": (r: any) => r.customers?.name || "",
              "Sales Agent": (r: any) => r.sales_agent || "",
              "Status": (r: any) => r.status,
              "Payment Terms": (r: any) => r.payment_terms ? `${r.payment_terms} days` : "",
              "Due Date": (r: any) => getDueDate(r) || "",
              "Valid Until": (r: any) => r.valid_until || "",
              "Quotation Total": (r: any) => r.total_amount,
              "Notes": (r: any) => r.notes || "",
            }}
            childItems={{
              table: "quotation_items",
              foreignKey: "quotation_id",
              select: "*, items(name, sku), item_variations(name, sku)",
              columns: {
                "Item Name": (li: any) => li.item_name || li.items?.name || "",
                "SKU": (li: any) => li.items?.sku || li.item_variations?.sku || "",
                "Variation": (li: any) => li.item_variations?.name || "",
                "Quantity": (li: any) => Number(li.quantity || 0),
                "Price Before Discount": (li: any) => loadDiscount(li).price,
                "Discount": (li: any) => discountText(li.discount, (n) => n.toFixed(2)),
                "Unit Price": (li: any) => Number(li.unit_price || 0),
                "Line Total": (li: any) => Number(li.quantity || 0) * Number(li.unit_price || 0),
              },
            }}
            dateField={(r: any) => r.quotation_date || ""}
            fileName="Quotations"
          />
          <Button onClick={() => { resetForm(); setCreateOpen(true); }} className="rounded-lg h-9 px-4 text-sm font-medium">
            <Plus className="h-4 w-4 mr-1.5" /> New Quotation
          </Button>
        </div>
      </div>

      {/* One row that scrolls sideways on a phone, instead of wrapping. */}
      <div className="flex gap-1 overflow-x-auto rounded-lg border bg-card p-0.5 sm:flex-wrap [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {([
          { key: "all", label: `All (${filtered.length})` },
          { key: "draft", label: `Draft (${statusCounts.draft})` },
          { key: "sent", label: `Sent (${statusCounts.sent})` },
          { key: "accepted", label: `Accepted (${statusCounts.accepted})` },
          { key: "rejected", label: `Rejected (${statusCounts.rejected})` },
        ] as const).map((b) => (
          <button
            key={b.key}
            type="button"
            onClick={() => setQuickFilter(b.key)}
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
            <FilterCombobox
              value={filterCustomer}
              onChange={setFilterCustomer}
              options={availableCustomers.map((c: any) => ({ value: c.id, label: c.name }))}
              allLabel="All Customers"
              placeholder="Search customer..."
              className="h-9 sm:h-8 sm:w-44 text-sm"
            />
          </div>
          <div className="space-y-1">
            <Label className="text-xs font-medium">Sales Agent</Label>
            <FilterCombobox
              value={filterAgent}
              onChange={setFilterAgent}
              options={availableAgents.map((a) => ({ value: a, label: a }))}
              allLabel="All Agents"
              placeholder="Search agent..."
              className="h-9 sm:h-8 sm:w-44 text-sm"
            />
          </div>
          <Button variant="ghost" size="sm" onClick={clearFilters} className="h-8 text-xs">Clear</Button>
        </div>
      )}


      {/* Create / Edit Dialog */}
      <Dialog open={createOpen} onOpenChange={handleClose}>
        <DialogContent className="max-w-2xl max-h-[90vh] overflow-y-auto">
          <DialogHeader><DialogTitle className="text-lg">{editId ? "Edit Quotation" : "New Quotation"}</DialogTitle></DialogHeader>
          <div className="grid gap-4 pt-2">
            {/* Only when the toolbar says "All branches"; with one already
                chosen there is nothing to ask. */}
            {!activeBranchId && (
              <div className="space-y-1.5">
                <Label className="text-xs font-medium">Branch</Label>
                <Select value={form.branch_id} onValueChange={(v) => setForm({ ...form, branch_id: v })}>
                  <SelectTrigger className="h-9"><SelectValue placeholder="Which branch is this quotation for?" /></SelectTrigger>
                  <SelectContent>
                    {branches.map((b) => (
                      <SelectItem key={b.id} value={b.id}>{b.branch_name} ({b.branch_code})</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {!form.branch_id && (
                  <p className="text-[11px] text-muted-foreground">
                    Needed before this quotation can be saved. Stock shown below follows your choice.
                  </p>
                )}
              </div>
            )}
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label className="text-xs font-medium">Customer</Label>
                <CustomerSearchWithCreate customers={customers} value={form.customer_id} onChange={handleCustomerChange} />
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
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              <div className="space-y-1.5">
                <Label className="text-xs font-medium">Quotation Date</Label>
                <DateField
                  value={form.quotation_date}
                  onChange={v => {
                    // Moving the date moves the due date with it when terms are set.
                    const days = parseInt(form.payment_terms);
                    const due = v && !isNaN(days) && days >= 0 ? format(addDays(parseISO(v), days), "yyyy-MM-dd") : form.payment_due_date;
                    setForm({ ...form, quotation_date: v, payment_due_date: due });
                  }}
                />
              </div>
              <div className="space-y-1.5">
                <Label className="text-xs font-medium">Valid Until</Label>
                <DateField value={form.valid_until} onChange={v => setForm({ ...form, valid_until: v })} />
              </div>
              <div className="space-y-1.5">
                <Label className="text-xs font-medium">Payment Terms (days)</Label>
                <Input type="number" min={0} value={form.payment_terms} onChange={e => {
                  const v = e.target.value;
                  const days = parseInt(v);
                  let due = form.payment_due_date;
                  if (!isNaN(days) && days >= 0) {
                    const base = form.quotation_date ? parseISO(form.quotation_date) : new Date();
                    due = format(addDays(base, days), "yyyy-MM-dd");
                  }
                  setForm({ ...form, payment_terms: v, payment_due_date: due });
                }} className="h-9" placeholder="e.g. 30" />
              </div>
              <div className="space-y-1.5">
                <Label className="text-xs font-medium">Payment Due Date</Label>
                <DateField value={form.payment_due_date} onChange={v => setForm({ ...form, payment_due_date: v })} />
              </div>
            </div>
            <div className="space-y-1.5">
              <Label className="text-xs font-medium">Notes</Label>
              <Textarea value={form.notes} onChange={e => setForm({ ...form, notes: e.target.value })} className="resize-none" rows={2} />
            </div>

            <div>
              <div className="flex items-center justify-between mb-3">
                <Label className="text-xs font-medium">Line Items</Label>
                <div className="flex gap-1.5">
                  <Button variant="outline" size="sm" onClick={() => setPriceListOpen(true)} className="h-7 rounded-md text-xs"><BookOpen className="h-3 w-3 mr-1" /> From price list</Button>
                  <Button variant="outline" size="sm" onClick={lineAdder.add} className="h-7 rounded-md text-xs"><Plus className="h-3 w-3 mr-1" /> Add</Button>
                </div>
                <PriceListPickerDialog open={priceListOpen} onOpenChange={setPriceListOpen} onPick={addFromPriceList} customerId={form.customer_id || null} />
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
                          <Input type="number" inputMode="decimal" step="any" min={0} value={line.unit_price} onChange={e => setLines(lines.map((l, i) => i === idx ? { ...l, unit_price: e.target.value, priceSource: e.target.value === "" ? undefined : "manual" } : l))} className="h-9 text-sm numeric-field" placeholder="Price" />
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
                      {lineTotal(line) > 0 && (
                        <p className="mt-1 text-[11px] text-muted-foreground text-right tabular-nums">
                          {parseQty(line.quantity)} × {peso(lineNet(line))}
                          {lineNet(line) !== parsePrice(line.unit_price) && <> ({peso(parsePrice(line.unit_price))} less {discountText((line.discountMode ?? "pct") === "pct" ? `${line.discount}%` : line.discount, peso)})</>}
                          {" "}= <span className="font-medium text-foreground">{peso(lineTotal(line))}</span>
                        </p>
                      )}
                      {line.priceSource && parsePrice(line.unit_price) > 0 && (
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
                            Lacking {Number((wanted - have).toFixed(3))}: only {have} in stock. The quotation can be saved, but not turned into an invoice until restocked.
                          </p>
                        );
                      })()}
                      {(line.item_id || line.item_name) && parsePrice(line.unit_price) <= 0 && (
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
                <span className="text-sm font-semibold">Total: {peso(lines.reduce((s, l) => s + lineTotal(l), 0))}</span>
              </div>
            </div>
            {hasMissingPrice && (
              <div className="rounded-md border border-amber-300 bg-amber-50 dark:bg-amber-950/30 px-3 py-2 text-xs text-amber-900 dark:text-amber-200">
                Warning: One or more items do not have a price. You can still save this quotation.
              </div>
            )}
            <Button
              onClick={async () => {
                // A quotation may go ahead short of stock; it is the invoice
                // that is blocked. Said now, so it is no surprise later.
                const save = () => (editId ? editMut.mutate() : createMut.mutate());
                const shortages = await checkStoreStock(
                  lines.map((l: any) => ({
                    item_id: l.item_id || null,
                    variation_id: l.variation_id || null,
                    quantity: parseQty(l.quantity) || 0,
                  })),
                  quotationBranchId ?? activeBranchId ?? null,
                  { includeWarehouse: true },
                ).catch(() => []);
                if (shortages.length > 0) {
                  setShortageNotice({
                    title: "Some products are lacking",
                    description: "You can still save this quotation, but it can't be turned into an invoice until these are restocked.",
                    shortages,
                    proceedLabel: editId ? "Update anyway" : "Create anyway",
                    onProceed: save,
                  });
                  return;
                }
                save();
              }}
              disabled={createMut.isPending || editMut.isPending}
              className="rounded-lg h-9"
            >
              {editId ? "Update Quotation" : "Create Quotation"}
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      {/* View Details Dialog */}
      <Dialog open={!!viewQ} onOpenChange={() => setViewQ(null)}>
        <DialogContent className={isAdmin ? "max-w-3xl max-h-[90vh] overflow-y-auto" : "max-w-lg max-h-[90vh] overflow-y-auto"}>
          <DialogHeader><DialogTitle className="text-lg">Quotation Details</DialogTitle></DialogHeader>
          {(() => {
            const q: any = quotations.find((x: any) => x.id === viewQ);
            if (q && isQuotationLocked(q.status)) {
              return (
                <div className="flex items-start gap-2 rounded-md border border-amber-300 bg-amber-50 dark:bg-amber-950/30 p-2.5 text-xs text-amber-900 dark:text-amber-200">
                  <Lock className="h-3.5 w-3.5 mt-0.5 shrink-0" />
                  <span>
                    {isAdmin
                      ? "This quotation has been accepted. You can still edit it as an admin — it changes what the customer agreed to."
                      : QUOTATION_LOCK_MESSAGE}
                  </span>
                </div>
              );
            }
            return null;
          })()}
          <div className="data-table-wrapper mt-2">
            <Table>
              <TableHeader><TableRow><TableHead className="text-xs">SKU</TableHead><TableHead className="text-xs">Item</TableHead><TableHead className="text-xs">Qty</TableHead><TableHead className="text-xs text-right">Price</TableHead>{isAdmin && <TableHead className="text-xs text-right">Cost</TableHead>}<TableHead className="text-xs text-right">Total</TableHead>{isAdmin && <TableHead className="text-xs text-right">Profit</TableHead>}</TableRow></TableHeader>
              <TableBody>
                {qItems.map(qi => {
                  const unitCost = lineCosts?.[qi.id];
                  const lineProfit = unitCost == null ? null : qi.quantity * (Number(qi.unit_price) - unitCost);
                  return (
                  <TableRow key={qi.id}>
                     <TableCell className="tabular-nums text-xs text-primary font-medium">{(qi as any).item_variations?.sku || qi.items?.sku || "—"}</TableCell>
                     <TableCell className="text-sm font-medium">{(qi as any).item_variations?.name || (qi as any).item_name || qi.items?.name || "—"}</TableCell>
                    <TableCell className="text-sm">{qi.quantity}</TableCell>
                    <TableCell className="text-sm text-right">
                      {peso(Number(qi.unit_price))}
                      {(qi as any).discount && (
                        <div className="text-[11px] text-muted-foreground whitespace-nowrap">
                          <s>{peso(loadDiscount(qi as any).price)}</s> less {discountText((qi as any).discount, peso)}
                        </div>
                      )}
                    </TableCell>
                    {isAdmin && (
                      <TableCell className="text-sm text-right tabular-nums text-muted-foreground">
                        {lineCosts === undefined ? "…" : unitCost == null ? "—" : peso(unitCost)}
                      </TableCell>
                    )}
                    <TableCell className="text-sm text-right font-medium">{peso(qi.quantity * Number(qi.unit_price))}</TableCell>
                    {isAdmin && (
                      <TableCell className={`text-sm text-right tabular-nums font-medium ${lineProfit != null && lineProfit < 0 ? "text-destructive" : "text-emerald-600 dark:text-emerald-400"}`}>
                        {lineProfit == null ? <span className="text-muted-foreground">—</span> : peso(lineProfit)}
                      </TableCell>
                    )}
                  </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
          {costSummary && (
            <div className="mt-3 rounded-md border bg-muted/30 p-3">
              <div className="mb-2 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Admin only · not on the PDF</div>
              <div className="grid grid-cols-2 gap-x-4 gap-y-1.5 text-sm sm:grid-cols-4">
                <div><div className="text-[11px] text-muted-foreground">{costSummary.uncosted > 0 ? "Total (with cost)" : "Total"}</div><div className="font-semibold tabular-nums">{peso(costSummary.costedTotal)}</div></div>
                <div><div className="text-[11px] text-muted-foreground">Cost</div><div className="font-semibold tabular-nums">{peso(costSummary.cost)}</div></div>
                <div><div className="text-[11px] text-muted-foreground">Profit</div><div className={`font-semibold tabular-nums ${costSummary.profit < 0 ? "text-destructive" : "text-emerald-600 dark:text-emerald-400"}`}>{peso(costSummary.profit)}</div></div>
                <div><div className="text-[11px] text-muted-foreground">Margin</div><div className="font-semibold tabular-nums">{costSummary.margin == null ? "—" : `${costSummary.margin.toFixed(1)}%`}</div></div>
              </div>
              <p className="mt-2 text-xs text-muted-foreground">
                {costSummary.costedTotal === 0
                  ? "No line has a cost, so profit can't be worked out."
                  : costSummary.profit > 0
                    ? <>Room to discount: up to <span className="font-medium text-foreground">{peso(costSummary.profit)}</span> before selling at cost{costSummary.uncosted > 0 ? " on these lines" : ""}.</>
                    : "No room to discount: this quotation is at or below cost."}
              </p>
              {costSummary.uncosted > 0 && (
                <p className="mt-1.5 flex items-start gap-1 text-xs text-amber-700 dark:text-amber-400">
                  <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
                  <span>
                    {costSummary.uncosted} line{costSummary.uncosted === 1 ? " has" : "s have"} no cost (typed in, or no cost on file) and {costSummary.uncosted === 1 ? "is" : "are"} left out of profit. Whole quotation: {peso(costSummary.total)}.
                  </span>
                </p>
              )}
            </div>
          )}
        </DialogContent>
      </Dialog>

      {/* Phones get stacked cards, as on Invoices. */}
      <div className="md:hidden space-y-2">
        {sortedQuotations.length === 0 ? (
          <div className="rounded-lg border bg-card">
            <div className="empty-state"><FileText className="empty-state-icon" /><p className="text-sm">No quotations</p></div>
          </div>
        ) : (
          sortedQuotations.map((q: any) => (
            <QuotationMobileCard
              key={q.id}
              quotation={q}
              locked={isQuotationLocked(q.status)}
              selected={selectedIds.has(q.id)}
              onToggleSelect={() => toggleOne(q.id)}
              actions={renderQuotationActions(q)}
              renderDetails={() => <QuotationLinesExpanded quotationId={q.id} branchId={q.branch_id ?? activeBranchId ?? null} isAdmin={isAdmin} />}
            />
          ))
        )}
      </div>

      <div className="data-table-wrapper hidden md:block">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="w-8 px-1" />
              <TableHead className="w-10"><Checkbox checked={quickFiltered.length > 0 && selectedIds.size === quickFiltered.length} onCheckedChange={toggleAll} /></TableHead>
              <SortableHeader sortKey="quotation_number" label="Quotation #" sort={sort} onToggle={toggle} />
              <SortableHeader sortKey="customer" label="Customer" sort={sort} onToggle={toggle} />
              <SortableHeader sortKey="sales_agent" label="Sales Agent" sort={sort} onToggle={toggle} />
              <SortableHeader sortKey="quotation_date" label="Date" sort={sort} onToggle={toggle} />
              <SortableHeader sortKey="status" label="Status" sort={sort} onToggle={toggle} />
              <SortableHeader sortKey="total_amount" label="Total" sort={sort} onToggle={toggle} align="right" />
              <TableHead className="text-xs text-right w-28">Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {sortedQuotations.length === 0 ? (
              <TableRow><TableCell colSpan={9}><div className="empty-state"><FileText className="empty-state-icon" /><p className="text-sm">No quotations</p></div></TableCell></TableRow>
            ) : sortedQuotations.map((q: any) => {
              const locked = isQuotationLocked(q.status);
              const open = expandedIds.has(q.id);
              return (
              <Fragment key={q.id}>
              <TableRow className={cn(selectedIds.has(q.id) ? "bg-muted/40" : "hover:bg-muted/30", open && "border-b-0")}>
                <TableCell className="w-8 px-1"><ExpandToggle open={open} onToggle={() => setExpandedIds((s) => toggleInSet(s, q.id))} label="items" /></TableCell>
                <TableCell><Checkbox checked={selectedIds.has(q.id)} onCheckedChange={() => toggleOne(q.id)} /></TableCell>
                <TableCell className="tabular-nums text-xs font-semibold whitespace-nowrap">
                  <span className="inline-flex items-center gap-1">
                    {docNo(q.quotation_number)}
                    {locked && <Lock className="h-3 w-3 text-amber-500" aria-label="Locked" />}
                  </span>
                </TableCell>
                <TableCell className="text-sm">{q.customers?.name || "—"}</TableCell>
                <TableCell className="text-sm">{q.sales_agent || "—"}</TableCell>
                <TableCell className="text-sm text-muted-foreground tabular-nums whitespace-nowrap">{q.quotation_date}</TableCell>
                <TableCell><StatusBadge status={q.status} /></TableCell>
                <TableCell className="text-right text-sm font-medium tabular-nums">{peso(Number(q.total_amount))}</TableCell>
                <TableCell className="text-right">
                  <div className="flex justify-end gap-0.5">
                    {renderQuotationActions(q)}
                  </div>
                </TableCell>
              </TableRow>
              {open && (
                <TableRow className="bg-muted/20 hover:bg-muted/20">
                  <TableCell colSpan={9} className="pt-0 pl-12">
                    <QuotationLinesExpanded quotationId={q.id} branchId={q.branch_id ?? activeBranchId ?? null} isAdmin={isAdmin} />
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
            Showing {sortedQuotations.length} of {sortedAll.length} quotations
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

      <DocumentPreview open={previewOpen} onClose={() => setPreviewOpen(false)} data={previewData} />

      {/* Single delete confirmation */}
      <AlertDialog open={!!deleteConfirm} onOpenChange={(open) => { if (!open) setDeleteConfirm(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete Quotation</AlertDialogTitle>
            <AlertDialogDescription>Are you sure you want to delete this quotation? This action cannot be undone.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction className="bg-destructive text-destructive-foreground hover:bg-destructive/90" onClick={() => { if (deleteConfirm) deleteMut.mutate(deleteConfirm); setDeleteConfirm(null); }}>Delete</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Bulk delete confirmation */}
      <AlertDialog open={bulkDeleteConfirm} onOpenChange={setBulkDeleteConfirm}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete {selectedIds.size} Quotation{selectedIds.size !== 1 ? "s" : ""}</AlertDialogTitle>
            <AlertDialogDescription>Are you sure you want to delete {selectedIds.size} selected quotation{selectedIds.size !== 1 ? "s" : ""}? This action cannot be undone.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction className="bg-destructive text-destructive-foreground hover:bg-destructive/90" onClick={() => { bulkDeleteMut.mutate(); setBulkDeleteConfirm(false); }}>Delete All</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
