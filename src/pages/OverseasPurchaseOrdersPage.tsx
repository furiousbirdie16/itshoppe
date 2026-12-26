import { Fragment, useEffect, useMemo, useState } from "react";
import { ExpandToggle, toggleInSet } from "@/components/ExpandToggle";
import { OverseasPOLinesPanel } from "@/components/OverseasPOLinesPanel";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import {
  getOverseasPurchaseOrders, createOverseasPurchaseOrder, updateOverseasPurchaseOrder, deleteOverseasPurchaseOrder,
  getOverseasSuppliers, generateOverseasPONumber, getOverseasPOItems, createOverseasPOItems, saveOverseasPOLines, getItems, getItemsWithStock, receiveOverseasPO, unreceiveOverseasPO, getAllOverseasPOItems, getShipments,
  createShipment, updateShipment, deleteShipment, getCashAccounts, getCashTransactions,
  getLastOverseasCosts, lastOverseasCostKey,
  getOverseasPoPayments, createOverseasPoPayment, deleteOverseasPoPayment, freshDocumentRow } from "@/lib/api";
import type { ShipmentTracking } from "@/types/database";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import { Plus, Pencil, Trash2, ShoppingCart, Eye, X, PackageCheck, Upload, Search, FileDown, Truck, BadgeDollarSign, HandCoins, ArrowUp, ArrowDown, MapPin, Container, MoreHorizontal, Send } from "lucide-react";
import { EveronSendDialog } from "@/components/EveronSendDialog";
import { lineIsForEveron, sendPoToEveron, type EveronPoFields } from "@/lib/everon-po-link";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { moveItem } from "@/lib/reorder";
import { useDragReorder } from "@/hooks/use-drag-reorder";
import { DragHandle } from "@/components/DragHandle";
import { useLineAdder } from "@/hooks/use-line-adder";

import ExportButton from "@/components/ExportButton";
import OverseasPOBulkUploadDialog from "@/components/OverseasPOBulkUploadDialog";
import { DocumentPreview } from "@/components/DocumentPreview";
import { toast } from "sonner";
import { peso } from "@/lib/currency";
import { StatusBadge } from "@/components/StatusBadge";
import { OverseasPOMobileCard } from "@/components/OverseasPOMobileCard";
import { OverseasPOItemsBreakdown, ReceivedProgress } from "@/components/OverseasPOItemsBreakdown";
import { addMonths, format } from "date-fns";
import { ItemSearch } from "@/components/ItemSearch";
import type { OverseasPurchaseOrder, OverseasSupplier, OverseasPurchaseOrderItem } from "@/types/database";
import type { DocumentData } from "@/lib/pdf";
import { Checkbox } from "@/components/ui/checkbox";
import { BulkEditDialog, type BulkField } from "@/components/BulkEditDialog";
import { DateField } from "@/components/DateField";
import { useSort } from "@/hooks/use-sort";
import { SortableHeader } from "@/components/SortableHeader";
import { usePermissions } from "@/lib/permissions";
import { isForeign, fxPosition, foreignAmount } from "@/lib/fx";
import { useBranch } from "@/contexts/BranchContext";
import { BranchScope } from "@/components/BranchScope";
import { supabase } from "@/integrations/supabase/client";
import { FileText, Image as ImageIcon, ExternalLink } from "lucide-react";
import { CargoCostDialog } from "@/components/CargoCostDialog";
import { ReceiptCostReview } from "@/components/ReceiptCostReview";
import { applyReceiptCosts, getPoCargo, getPoItemCosts, getStockAndCost, type ReceiptCostRow as ReceiptCostApiRow } from "@/lib/landed-cost-api";
import { buildReceiptCostRows, type ReceiptCostRow } from "@/lib/receipt-cost";
import { docNo } from "@/lib/doc-number";
import { cn } from "@/lib/utils";
import { searchMatches } from "@/lib/search";

interface LineItem {
  /** The existing row, when this line is one the PO already had. Carried so an
   *  edit can update it in place and keep what was already received. */
  id?: string;
  item_name: string;
  description: string;
  quantity: number | "";
  unit_cost: number | "";
  item_id: string;
}

interface IncomingStockRow {
  id: string;
  po_id: string;
  po_number: string;
  supplier_name: string;
  status: string;
  currency: "USD" | "RMB";
  exchange_rate: number;
  order_date: string;
  expected_delivery: string | null;
  item_name: string;
  description: string;
  sku: string;
  ordered_quantity: number;
  received_quantity: number;
  remaining_quantity: number;
  unit_cost: number;
  line_total: number;
  php_value: number;
}

const emptyLine = (): LineItem => ({ item_name: "", description: "", quantity: "", unit_cost: "", item_id: "" });

// Radix Select cannot hold an empty string, so "no PO" needs a sentinel.
const NO_PO = "__no_po__";
// Same for "paid from no account".
const NO_ACCOUNT = "__no_account__";

const emptyTracking = () => ({
  po_id: "",
  tracking_number: "",
  shipping_method: "",
  warehouse_received_date: "",
  ship_date: "",
  estimated_arrival: "",
  actual_arrival: "",
  status: "in_transit" as ShipmentTracking["status"],
  notes: "",
});

const TRACKING_STATUS_LABELS: Record<ShipmentTracking["status"], string> = {
  in_transit: "In Transit",
  customs: "At Customs",
  delivered: "Delivered",
};

// Shipment statuses are their own vocabulary — StatusBadge maps PO and invoice
// statuses, and teaching it these would mix two unrelated sets.
const TRACKING_STATUS_STYLES: Record<ShipmentTracking["status"], string> = {
  in_transit: "bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-400",
  customs: "bg-yellow-100 text-yellow-700 dark:bg-yellow-900/30 dark:text-yellow-400",
  delivered: "bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400",
};

function TrackingStatusBadge({ status }: { status: ShipmentTracking["status"] }) {
  return (
    <span className={`inline-flex rounded-full px-2 py-0.5 text-xs font-medium ${TRACKING_STATUS_STYLES[status] || ""}`}>
      {TRACKING_STATUS_LABELS[status] || status}
    </span>
  );
}

/**
 * Whether a PO's status says it has been paid in full.
 *
 * At module scope because the money helpers above the component body need it,
 * and reading a const declared further down is a temporal dead zone that
 * blanks this page — a trap this file has fallen into twice.
 */
const isPaidStatus = (s: string) =>
  ["paid_not_shipped", "shipped", "partially_received", "pending_cargo_adjustment", "cargo_adjusted", "received"].includes(s);

const isShippedStatus = (s: string) =>
  ["shipped", "shipped_not_paid", "partially_received", "pending_cargo_adjustment", "cargo_adjusted", "received"].includes(s);

export default function OverseasPurchaseOrdersPage() {
  const queryClient = useQueryClient();
  const { isAdmin } = usePermissions();
  /** The PO whose cargo bill is being entered (admin only). */
  const [cargoPO, setCargoPO] = useState<OverseasPurchaseOrder | null>(null);
  const [everonPO, setEveronPO] = useState<OverseasPurchaseOrder | null>(null);
  const { branches, activeBranchId } = useBranch();
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<OverseasPurchaseOrder | null>(null);
  const [supplierId, setSupplierId] = useState("");
  const [status, setStatus] = useState<string>("unpaid");
  const [orderDate, setOrderDate] = useState("");
  const [expectedDelivery, setExpectedDelivery] = useState("");
  const [paymentDueDate, setPaymentDueDate] = useState("");
  const [notes, setNotes] = useState("");
  const [branchId, setBranchId] = useState("");
  const [lines, setLines] = useState<LineItem[]>([emptyLine()]);
  const dragLines = useDragReorder((from, to) => setLines((l) => moveItem(l, from, to)));
  const [exchangeRate, setExchangeRate] = useState("1");
  // Typed a rate by hand on this order: stop filling it in automatically.
  const [rateTyped, setRateTyped] = useState(false);
  const [paidFromAccountId, setPaidFromAccountId] = useState("");
  const [currency, setCurrency] = useState<"USD" | "RMB">("USD");
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  /** POs opened to show their items. */
  const [expandedIds, setExpandedIds] = useState<Set<string>>(new Set());
  const [bulkUploadOpen, setBulkUploadOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<"all" | "not_shipped" | "incoming" | "received">("all");
  const [incomingSearch, setIncomingSearch] = useState("");
  const [incomingSupplierFilter, setIncomingSupplierFilter] = useState<string>("all");
  const [incomingReceiptFilter, setIncomingReceiptFilter] = useState<string>("incoming");
  const [previewData, setPreviewData] = useState<DocumentData | null>(null);
  const [previewOpen, setPreviewOpen] = useState(false);

  const toggleAll = () => {
    if (filteredOrders.length > 0 && filteredOrders.every((o) => selectedIds.has(o.id))) setSelectedIds(new Set());
    else setSelectedIds(new Set(filteredOrders.map((o) => o.id)));
  };
  const toggleOne = (id: string) => {
    const next = new Set(selectedIds);
    if (next.has(id)) next.delete(id); else next.add(id);
    setSelectedIds(next);
  };

  const bulkDeleteMut = useMutation({
    mutationFn: async () => { for (const id of selectedIds) await deleteOverseasPurchaseOrder(id); },
    onSuccess: () => { queryClient.invalidateQueries({ queryKey: ["overseas_pos"] }); queryClient.invalidateQueries({ queryKey: ["overseas_po_items_all"] });
      queryClient.invalidateQueries({ queryKey: ["last-overseas-costs"] }); setSelectedIds(new Set()); toast.success(`Deleted ${selectedIds.size} POs`); },
  });

  // View dialog
  const [viewPO, setViewPO] = useState<OverseasPurchaseOrder | null>(null);

  // Down payments. A supplier often takes a deposit and the balance later; each
  // payment is its own withdrawal, and marking the PO paid settles only the rest.
  const [payPO, setPayPO] = useState<OverseasPurchaseOrder | null>(null);
  const [payForm, setPayForm] = useState({
    amount: "",
    payment_date: new Date().toISOString().slice(0, 10),
    cash_account_id: "",
    notes: "",
  });
  /**
   * When each PO's cargo costs were applied to its items. Admin only, like
   * the cargo itself; staff get an empty map and see no tag.
   */
  const { data: cargoAppliedAt = new Map<string, string>() } = useQuery({
    queryKey: ["overseas_po_cargo_applied"],
    enabled: isAdmin,
    queryFn: async () => {
      const { data, error } = await (supabase as any)
        .from("overseas_po_cargo").select("po_id, applied_at").not("applied_at", "is", null);
      if (error) throw error;
      return new Map<string, string>((data || []).map((r: any) => [r.po_id, r.applied_at]));
    },
  });
  const cargoTag = (poId: string | undefined) => {
    const at = poId ? cargoAppliedAt.get(poId) : undefined;
    if (!at) return null;
    return (
      <span
        className="inline-flex items-center gap-1 rounded-full bg-success/10 px-2 py-0.5 text-[11px] font-medium text-success whitespace-nowrap"
        title={`Cargo costs applied to the items on ${new Date(at).toLocaleDateString()}`}
      >
        <Container className="h-3 w-3" /> Cargo applied
      </span>
    );
  };

  /** Where this PO went in Everon, once it has been sent. */
  const everonTag = (po: OverseasPurchaseOrder) => {
    const e = po as OverseasPurchaseOrder & EveronPoFields;
    if (!e.everon_po_number) return null;
    return (
      <span
        className="inline-flex items-center gap-1 rounded-full bg-primary/10 px-2 py-0.5 text-[11px] font-medium text-primary whitespace-nowrap"
        title={`Sent to Everon${e.everon_sent_at ? ` on ${new Date(e.everon_sent_at).toLocaleDateString()}` : ""}${e.everon_status === "received" ? " · received there" : ""}`}
      >
        <Send className="h-3 w-3" /> Everon {e.everon_po_number}
      </span>
    );
  };

  // Sends each ticked PO, leaving out the lines left out last time. One that
  // fails doesn't stop the rest; they are listed at the end.
  const bulkEveronMut = useMutation({
    mutationFn: async () => {
      const done: string[] = [];
      const failed: string[] = [];
      for (const id of selectedIds) {
        const po = orders.find((o) => o.id === id) as (OverseasPurchaseOrder & EveronPoFields) | undefined;
        if (!po) continue;
        try {
          await sendPoToEveron(po.id, po.everon_excluded_line_ids ?? []);
          done.push(docNo(po.po_number));
        } catch (e: any) {
          failed.push(`${docNo(po.po_number)}: ${e.message}`);
        }
      }
      return { done, failed };
    },
    onSuccess: ({ done, failed }) => {
      queryClient.invalidateQueries({ queryKey: ["overseas_pos"] });
      if (done.length) toast.success(`Sent ${done.length} PO${done.length === 1 ? "" : "s"} to Everon`);
      if (failed.length) toast.error(`Not sent — ${failed.join("; ")}`, { duration: 12000 });
      if (!failed.length) setSelectedIds(new Set());
    },
  });

  const { data: poPayments = [] } = useQuery({
    queryKey: ["overseas_po_payments"],
    queryFn: getOverseasPoPayments,
  });
  const paymentsByPo = useMemo(() => {
    const map = new Map<string, typeof poPayments>();
    for (const pmt of poPayments) {
      const arr = map.get(pmt.po_id) || [];
      arr.push(pmt);
      map.set(pmt.po_id, arr);
    }
    return map;
  }, [poPayments]);
  const paidSoFar = (poId: string) =>
    (paymentsByPo.get(poId) || []).reduce((sum, pmt) => sum + Number(pmt.amount || 0), 0);
  /**
   * Pesos still owed on a PO after its deposits. Deposits are taken off at the
   * peso cost fixed when each was paid — the same figure the Supplier POs card
   * subtracts — so the list and the card agree.
   */
  const phpBalance = (po: OverseasPurchaseOrder) => {
    // Settled is settled, however the last of it was paid. Marking a PO paid
    // outright records no deposit, so a balance worked out from deposits alone
    // went on claiming the difference was still owed.
    if (isPaidStatus(po.status)) return 0;
    const paidPhp = (paymentsByPo.get(po.id) || []).reduce((sum, pmt) => sum + Number(pmt.php_amount || 0), 0);
    return Math.max(Number(po.total_amount) * Number(po.exchange_rate || 1) - paidPhp, 0);
  };

  /** The same, in the order's own currency, for the detail panel. */
  const foreignBalance = (po: OverseasPurchaseOrder) =>
    isPaidStatus(po.status) ? 0 : Math.max(Number(po.total_amount) - paidSoFar(po.id), 0);
  const invalidatePayments = () => {
    queryClient.invalidateQueries({ queryKey: ["overseas_po_payments"] });
    queryClient.invalidateQueries({ queryKey: ["overseas_pos"] });
    queryClient.invalidateQueries({ queryKey: ["dashboard"] });
    // Each payment is a withdrawal, so the Cash and Bank views go stale too.
    queryClient.invalidateQueries({ queryKey: ["cash-transactions"] });
    queryClient.invalidateQueries({ queryKey: ["cash-accounts"] });
  };
  const payCreateMut = useMutation({
    mutationFn: () => createOverseasPoPayment({
      po_id: payPO!.id,
      amount: parseFloat(payForm.amount),
      payment_date: payForm.payment_date,
      cash_account_id: payForm.cash_account_id || null,
      notes: payForm.notes,
    }),
    onSuccess: () => {
      invalidatePayments();
      setPayForm((f) => ({ ...f, amount: "", notes: "" }));
      toast.success("Payment recorded");
    },
    onError: (e: any) => toast.error(e.message),
  });
  const payDeleteMut = useMutation({
    mutationFn: deleteOverseasPoPayment,
    onSuccess: () => { invalidatePayments(); toast.success("Payment removed"); },
    onError: (e: any) => toast.error(e.message),
  });
  const openPay = (po: OverseasPurchaseOrder) => {
    setPayPO(po);
    setPayForm({
      amount: "",
      payment_date: new Date().toISOString().slice(0, 10),
      // Default to the account this PO would be paid from in full.
      cash_account_id: (po as any).paid_from_account_id || "",
      notes: "",
    });
  };

  // Receive dialog
  const [receiveOpen, setReceiveOpen] = useState<string | null>(null);
  const [receiveBranchId, setReceiveBranchId] = useState<string>("");
  const [receiveQtys, setReceiveQtys] = useState<Record<string, number>>({});
  const [undoQtys, setUndoQtys] = useState<Record<string, number>>({});
  // Admins confirm cost changes after entering quantities: the second step.
  const [receiveCostRows, setReceiveCostRows] = useState<ReceiptCostRow[] | null>(null);
  const [preparingCosts, setPreparingCosts] = useState(false);
  /** Lines ticked or unticked as Everon's by hand; the rest follow the PO. */
  const [receiveForEveron, setReceiveForEveron] = useState<Record<string, boolean>>({});
  const [receiveLocations, setReceiveLocations] = useState<Record<string, "warehouse" | "store">>({});
  const [receiveDate, setReceiveDate] = useState<string>(new Date().toISOString().split("T")[0]);

  // Receipt upload
  const [uploadingReceipt, setUploadingReceipt] = useState(false);
  const receiptPath = (viewPO as any)?.receipt_url as string | null | undefined;
  const { data: receiptSignedUrl } = useQuery({
    queryKey: ["overseas_po_receipt", viewPO?.id, receiptPath],
    queryFn: async () => {
      if (!receiptPath) return null;
      const { data } = await supabase.storage.from("overseas-po-receipts").createSignedUrl(receiptPath, 3600);
      return data?.signedUrl || null;
    },
    // Staff must never mint a URL for the supplier's receipt, panel or not.
    enabled: isAdmin && !!viewPO && !!receiptPath,
  });

  const handleReceiptUpload = async (file: File) => {
    if (!isAdmin) return;
    if (!viewPO) return;
    setUploadingReceipt(true);
    try {
      // A pasted screenshot often arrives with no filename, so fall back to the
      // MIME type rather than saving a file with no extension.
      const nameExt = file.name.includes(".") ? file.name.split(".").pop() : "";
      const ext = nameExt || file.type.split("/").pop() || "bin";
      const path = `${viewPO.id}/${Date.now()}.${ext}`;
      const { error: upErr } = await supabase.storage
        .from("overseas-po-receipts")
        .upload(path, file, { upsert: true, contentType: file.type });
      if (upErr) throw upErr;
      // remove old file if exists
      if (receiptPath && receiptPath !== path) {
        await supabase.storage.from("overseas-po-receipts").remove([receiptPath]);
      }
      await updateOverseasPurchaseOrder(viewPO.id, { receipt_url: path } as any);
      const updated = { ...viewPO, receipt_url: path } as any;
      setViewPO(updated);
      queryClient.invalidateQueries({ queryKey: ["overseas_pos"] });
      toast.success("Receipt uploaded");
    } catch (e: any) {
      toast.error(e?.message || "Failed to upload receipt");
    } finally {
      setUploadingReceipt(false);
    }
  };

  /** Screenshots are how these receipts usually arrive — from chat, not a scanner. */
  const handleReceiptPaste = (e: React.ClipboardEvent) => {
    if (!isAdmin || uploadingReceipt) return;
    const item = Array.from(e.clipboardData.items).find((i) => i.type.startsWith("image/"));
    const file = item?.getAsFile();
    if (file) {
      e.preventDefault();
      handleReceiptUpload(file);
    }
  };

  const handleReceiptRemove = async () => {
    if (!isAdmin) return;
    if (!viewPO || !receiptPath) return;
    try {
      await supabase.storage.from("overseas-po-receipts").remove([receiptPath]);
      await updateOverseasPurchaseOrder(viewPO.id, { receipt_url: null } as any);
      setViewPO({ ...viewPO, receipt_url: null } as any);
      queryClient.invalidateQueries({ queryKey: ["overseas_pos"] });
      toast.success("Receipt removed");
    } catch (e: any) {
      toast.error(e?.message || "Failed to remove receipt");
    }
  };


  const { data: orders = [], isLoading } = useQuery<OverseasPurchaseOrder[]>({ queryKey: ["overseas_pos"], queryFn: getOverseasPurchaseOrders });
  const statusBuckets: Record<string, "not_shipped" | "incoming" | "received"> = {
    unpaid: "not_shipped",
    paid_not_shipped: "not_shipped",
    draft: "not_shipped",
    shipped_not_paid: "incoming",
    shipped: "incoming",
    sent: "incoming",
    partially_received: "incoming",
    received: "received",
  };
  const branchNameById = useMemo(() => {
    const m = new Map<string, string>();
    for (const b of branches) m.set(b.id, `${b.branch_name} (${b.branch_code})`);
    return m;
  }, [branches]);
  // The orders of the branch picked in the top bar (every order on "All
  // branches"). The tab counts and totals are counted over these, so Gen San
  // does not show Manila's orders in its numbers.
  const branchOrders = useMemo(
    () => (activeBranchId ? orders.filter((o: any) => o.branch_id === activeBranchId) : orders),
    [orders, activeBranchId],
  );
  const filteredOrders = branchOrders.filter((order: any) => {
    if (statusFilter !== "all" && statusBuckets[order.status] !== statusFilter) return false;

    const q = search.trim().toLowerCase();
    if (!q) return true;
    return searchMatches(q, ...[
      order.po_number, docNo(order.po_number),
      order.overseas_suppliers?.name,
      order.status,
      order.currency,
      order.order_date,
      order.expected_delivery,
      order.notes,
      branchNameById.get(order.branch_id) || "",
    ]);
  });
  const bucketCounts = branchOrders.reduce(
    (acc, o: any) => {
      const b = statusBuckets[o.status];
      if (b) acc[b]++;
      return acc;
    },
    { not_shipped: 0, incoming: 0, received: 0 } as Record<string, number>,
  );
  const { data: suppliers = [] } = useQuery<OverseasSupplier[]>({ queryKey: ["overseas_suppliers"], queryFn: getOverseasSuppliers });
  // Stock shown by ItemSearch must come from item_branch_stock, not items.quantity.
  const { data: inventoryItems = [] } = useQuery({ queryKey: ["items-with-stock", activeBranchId], queryFn: () => getItemsWithStock(activeBranchId) });
  const { data: allPOItems = [] } = useQuery<OverseasPurchaseOrderItem[]>({ queryKey: ["overseas_po_items_all"], queryFn: getAllOverseasPOItems });
  const { data: shipments = [] } = useQuery<ShipmentTracking[]>({ queryKey: ["shipments"], queryFn: getShipments });

  // Accounts a PO can be paid from. The owner account is a liability, not money
  // to spend; the currency match is listed first because an RMB order is
  // normally paid in RMB.
  const { data: allCashAccounts = [] } = useQuery({ queryKey: ["cash-accounts"], queryFn: getCashAccounts });

  // What each item was last ordered at, so a reorder fills in its own price.
  const { data: lastCosts = {} } = useQuery({
    queryKey: ["last-overseas-costs"],
    queryFn: getLastOverseasCosts,
  });
  const payFromAccounts = useMemo(() => {
    const usable = allCashAccounts.filter((a) => a.is_active && a.account_type !== "owner");
    return [
      ...usable.filter((a) => a.currency === currency),
      ...usable.filter((a) => a.currency !== currency),
    ];
  }, [allCashAccounts, currency]);

  // What the foreign currency on hand actually cost, so a rate can be set from
  // the real figure rather than from memory. Admin-only: it reads bank
  // transactions, which staff cannot see anyway.
  const { data: fxTxns = [] } = useQuery({
    queryKey: ["cash-transactions", "all"],
    queryFn: () => getCashTransactions(),
    enabled: isAdmin,
  });
  const fxHoldings = useMemo(() => {
    return allCashAccounts
      .filter((a) => a.is_active && isForeign(a))
      .map((a) => ({ account: a, ...fxPosition(fxTxns.filter((t) => t.account_id === a.id)) }))
      .filter((h) => h.quantity > 0 || h.averageRate > 0);
  }, [allCashAccounts, fxTxns]);

  /** The rate held for the currency this order is in, if any. */
  const heldRate = fxHoldings.find((h) => h.account.currency === currency)?.averageRate || 0;
  const currentRate = Math.round(heldRate * 10000) / 10000;

  // A new order starts at what the currency is costing you now, and follows
  // it when the currency or supplier changes, until a rate is typed by hand.
  // Saved orders keep the rate they were made at.
  useEffect(() => {
    if (!open || editing || rateTyped || currentRate <= 0) return;
    setExchangeRate((prev) => (prev === String(currentRate) ? prev : String(currentRate)));
  }, [open, editing, rateTyped, currentRate, supplierId]);

  // ---- Tracking tab ----
  const [trackOpen, setTrackOpen] = useState(false);
  const [trackEditing, setTrackEditing] = useState<ShipmentTracking | null>(null);
  const [trackForm, setTrackForm] = useState(emptyTracking());
  const [trackSearch, setTrackSearch] = useState("");
  const [trackStatusFilter, setTrackStatusFilter] = useState<"all" | ShipmentTracking["status"]>("all");

  const invalidateShipments = () => queryClient.invalidateQueries({ queryKey: ["shipments"] });
  const trackCreateMut = useMutation({
    mutationFn: (data: Partial<ShipmentTracking>) => createShipment(data),
    onSuccess: () => { invalidateShipments(); setTrackOpen(false); toast.success("Tracking added"); },
    onError: (e: any) => toast.error(e?.message || "Failed to save tracking"),
  });
  const trackUpdateMut = useMutation({
    mutationFn: ({ id, data }: { id: string; data: Partial<ShipmentTracking> }) => updateShipment(id, data),
    onSuccess: () => { invalidateShipments(); setTrackOpen(false); toast.success("Tracking updated"); },
    onError: (e: any) => toast.error(e?.message || "Failed to save tracking"),
  });
  const trackDeleteMut = useMutation({
    mutationFn: deleteShipment,
    onSuccess: () => { invalidateShipments(); toast.success("Tracking deleted"); },
    onError: (e: any) => toast.error(e?.message || "Failed to delete tracking"),
  });

  const openTrackCreate = (poId?: string) => {
    setTrackEditing(null);
    setTrackForm({ ...emptyTracking(), po_id: poId || "" });
    setTrackOpen(true);
  };
  /**
   * Tracking for one PO, from the Purchase Orders tab. Edits the shipment
   * already against that PO if there is one, so the button does not quietly
   * create a second record for the same order.
   */
  const openTrackFor = (po: OverseasPurchaseOrder) => {
    const existing = shipmentByPo.get(po.id);
    if (existing) openTrackEdit(existing);
    else openTrackCreate(po.id);
  };

  const openTrackEdit = (s: ShipmentTracking) => {
    setTrackEditing(s);
    setTrackForm({
      po_id: s.po_id || "",
      tracking_number: s.tracking_number || "",
      shipping_method: s.shipping_method || "",
      warehouse_received_date: s.warehouse_received_date || "",
      ship_date: s.ship_date || "",
      estimated_arrival: s.estimated_arrival || "",
      actual_arrival: s.actual_arrival || "",
      status: s.status,
      notes: s.notes || "",
    });
    setTrackOpen(true);
  };

  const handleTrackSubmit = () => {
    if (!trackForm.tracking_number.trim()) { toast.error("Tracking number is required"); return; }
    if (trackForm.status === "delivered" && !trackForm.actual_arrival) {
      toast.error("Set the arrival date when marking a shipment delivered");
      return;
    }
    const data: Partial<ShipmentTracking> = {
      po_id: trackForm.po_id || null,
      tracking_number: trackForm.tracking_number.trim(),
      shipping_method: trackForm.shipping_method.trim(),
      warehouse_received_date: trackForm.warehouse_received_date || null,
      ship_date: trackForm.ship_date || null,
      estimated_arrival: trackForm.estimated_arrival || null,
      actual_arrival: trackForm.actual_arrival || null,
      status: trackForm.status,
      notes: trackForm.notes,
    };
    if (trackEditing) trackUpdateMut.mutate({ id: trackEditing.id, data });
    else trackCreateMut.mutate(data);
  };

  // Rows carry the PO and supplier names so the tab reads without opening a PO.
  const trackingRows = useMemo(() => {
    const byId = new Map(orders.map((o: any) => [o.id, o]));
    const rows = shipments.map((s) => {
      const po: any = s.po_id ? byId.get(s.po_id) : null;
      return {
        shipment: s,
        po_number: docNo(po?.po_number) || "—",
        supplier: po?.overseas_suppliers?.name || "—",
      };
    });
    const byStatus = trackStatusFilter === "all"
      ? rows
      : rows.filter((r) => r.shipment.status === trackStatusFilter);

    const q = trackSearch.trim().toLowerCase();
    if (!q) return byStatus;
    return byStatus.filter((r) =>
      searchMatches(q, ...[r.shipment.tracking_number, r.po_number, docNo(r.po_number), r.supplier, r.shipment.shipping_method]),
    );
  }, [shipments, orders, trackSearch, trackStatusFilter]);
  const shipmentByPo = useMemo(() => {
    const map = new Map<string, ShipmentTracking>();
    for (const s of shipments) {
      if (!s.po_id) continue;
      const existing = map.get(s.po_id);
      // prefer most recent (by ship_date or estimated_arrival)
      if (!existing) map.set(s.po_id, s);
      else {
        const a = new Date(s.ship_date || s.estimated_arrival || s.created_at || 0).getTime();
        const b = new Date(existing.ship_date || existing.estimated_arrival || existing.created_at || 0).getTime();
        if (a > b) map.set(s.po_id, s);
      }
    }
    return map;
  }, [shipments]);
  /**
   * The arrival date to show for a PO, and whether it is confirmed or a forecast.
   * A shipment marked delivered wins; otherwise the latest date the goods were
   * actually received counts as arrival. Anything else is an estimate and is
   * labelled as one, so a forecast is never mistaken for a real arrival.
   *
   * Declared above useSort on purpose: the ETA accessor calls it, and reading a
   * const before its declaration is a temporal dead zone that throws the moment
   * someone sorts by ETA, blanking the page.
   */
  const arrivalFor = (poId: string, expectedDelivery: string | null) => {
    const shipment = shipmentByPo.get(poId);
    if (shipment?.actual_arrival) return { date: shipment.actual_arrival, confirmed: true };
    const receivedDates = (allPOItems as any[])
      .filter((i) => i.po_id === poId && i.received_date)
      .map((i) => i.received_date as string)
      .sort();
    if (receivedDates.length) return { date: receivedDates[receivedDates.length - 1], confirmed: true };
    const estimate = shipment?.estimated_arrival || expectedDelivery;
    return estimate ? { date: estimate, confirmed: false } : null;
  };
  const { sort, toggle, sorted: sortedOrders } = useSort<OverseasPurchaseOrder>(filteredOrders, {
    po_number: (r) => r.po_number,
    supplier: (r: any) => r.overseas_suppliers?.name || "",
    branch: (r: any) => branchNameById.get(r.branch_id) || "",
    status: (r) => r.status,
    currency: (r) => r.currency,
    total_amount: (r) => Number(r.total_amount),
    php_total: (r) => Number(r.total_amount) * Number(r.exchange_rate || 1),
    order_date: (r) => r.order_date,
    expected_delivery: (r) => r.expected_delivery,
    eta: (r) => {
      const a = arrivalFor(r.id, r.expected_delivery);
      return a ? new Date(a.date).getTime() : null;
    },
  },
  // Most recent arrival first: the question this list is opened to answer is
  // what has landed and what is still coming, not which PO was raised last.
  { key: "eta", dir: "desc" });

  const itemsByPo = useMemo(() => {
    const map = new Map<string, OverseasPurchaseOrderItem[]>();
    for (const it of allPOItems) {
      const arr = map.get(it.po_id) || [];
      arr.push(it);
      map.set(it.po_id, arr);
    }
    return map;
  }, [allPOItems]);
  const { data: viewItems = [] } = useQuery<OverseasPurchaseOrderItem[]>({
    queryKey: ["overseas_po_items", viewPO?.id],
    queryFn: () => getOverseasPOItems(viewPO!.id),
    enabled: !!viewPO,
  });
  const { data: receiveItems = [] } = useQuery<OverseasPurchaseOrderItem[]>({
    queryKey: ["overseas_po_items", receiveOpen],
    queryFn: () => getOverseasPOItems(receiveOpen!),
    enabled: !!receiveOpen,
  });

  const createMut = useMutation({
    mutationFn: async () => {
      const bId = branchId || activeBranchId;
      if (!bId) throw new Error("Please select a branch before creating this PO.");
      const poNumber = await generateOverseasPONumber();
      const normalized = lines.map(l => ({ ...l, quantity: Number(l.quantity) || 0, unit_cost: Number(l.unit_cost) || 0 }));
      const total = normalized.reduce((s, l) => s + l.quantity * l.unit_cost, 0);
      const po = await createOverseasPurchaseOrder({
        po_number: poNumber,
        supplier_id: supplierId || null,
        status: status as any,
        order_date: orderDate || new Date().toISOString().slice(0, 10),
        expected_delivery: expectedDelivery || null,
        payment_due_date: paymentDueDate || null,
        notes,
        total_amount: total,
        currency,
        exchange_rate: parseFloat(exchangeRate) || 1,
        paid_from_account_id: paidFromAccountId || null,
        branch_id: bId,
      } as any);
      const valid = normalized.filter(l => l.item_name);
      if (valid.length > 0) {
        await createOverseasPOItems(valid.map(l => ({ po_id: po.id, item_name: l.item_name, description: l.description, quantity: l.quantity, unit_cost: l.unit_cost, item_id: l.item_id || null })));
      }
      return po;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["overseas_pos"] });
      queryClient.invalidateQueries({ queryKey: ["overseas_po_items_all"] });
      queryClient.invalidateQueries({ queryKey: ["last-overseas-costs"] });
      setOpen(false);
      toast.success("Overseas PO created");
    },
    onError: (e: any) => toast.error(e.message),
  });

  const updateMut = useMutation({
    mutationFn: async () => {
      if (!editing) throw new Error("No PO selected for editing");
      const normalized = lines.map(l => ({ ...l, quantity: Number(l.quantity) || 0, unit_cost: Number(l.unit_cost) || 0 }));
      const total = normalized.reduce((s, l) => s + l.quantity * l.unit_cost, 0);
      // Update the existing PO in place — never generate a new po_number or insert a new row.
      const updated = await updateOverseasPurchaseOrder(editing.id, {
        supplier_id: supplierId || null,
        status: status as any,
        order_date: orderDate || null,
        expected_delivery: expectedDelivery || null,
        payment_due_date: paymentDueDate || null,
        notes,
        total_amount: total,
        currency,
        exchange_rate: parseFloat(exchangeRate) || 1,
        paid_from_account_id: paidFromAccountId || null,
        ...(branchId ? { branch_id: branchId } : {}),
      } as any);
      const valid = normalized.filter(l => l.item_name);
      await saveOverseasPOLines(editing.id, valid.map(l => ({
        id: l.id,
        item_name: l.item_name,
        description: l.description,
        quantity: l.quantity,
        unit_cost: l.unit_cost,
        item_id: l.item_id || null,
      })));
      return updated;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["overseas_pos"] });
      queryClient.invalidateQueries({ queryKey: ["overseas_po_items_all"] });
      queryClient.invalidateQueries({ queryKey: ["last-overseas-costs"] });
      queryClient.invalidateQueries({ queryKey: ["overseas_po_items", editing?.id] });
      setOpen(false);
      setEditing(null);
      toast.success("Purchase Order updated successfully.");
    },
    onError: (e: any) => toast.error(e.message),
  });

  const deleteMut = useMutation({
    mutationFn: deleteOverseasPurchaseOrder,
    onSuccess: () => { queryClient.invalidateQueries({ queryKey: ["overseas_pos"] }); queryClient.invalidateQueries({ queryKey: ["overseas_po_items_all"] });
      queryClient.invalidateQueries({ queryKey: ["last-overseas-costs"] }); toast.success("Deleted"); },
  });

  // ---- Shipped / Paid quick toggles ----
  const statusFromFlags = (paid: boolean, shipped: boolean) =>
    paid && shipped ? "shipped" : paid ? "paid_not_shipped" : shipped ? "shipped_not_paid" : "unpaid";

  const statusMut = useMutation({
    mutationFn: async ({ id, status, expectedDelivery, paidFrom, rate }: { id: string; status: string; expectedDelivery?: string | null; paidFrom?: string | null; rate?: number }) =>
      updateOverseasPurchaseOrder(
        id,
        {
          status,
          ...(expectedDelivery !== undefined ? { expected_delivery: expectedDelivery } : {}),
          ...(paidFrom !== undefined ? { paid_from_account_id: paidFrom } : {}),
          ...(rate !== undefined ? { exchange_rate: rate } : {}),
        } as any,
        // A rate chosen in the pay dialog stays; it is not replaced by the account's average.
        { keepRate: rate !== undefined },
      ),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["overseas_pos"] });
      queryClient.invalidateQueries({ queryKey: ["dashboard"] });
      // Marking a PO paid withdraws from an account, so the Cash and Bank views
      // go stale behind this page unless they are refetched.
      queryClient.invalidateQueries({ queryKey: ["cash-transactions"] });
      queryClient.invalidateQueries({ queryKey: ["cash-accounts"] });
      toast.success("Status updated");
    },
    onError: (e: any) => toast.error(e.message),
  });

  /**
   * Marking an order shipped is the moment the supplier says when it lands, so
   * it is the moment to ask. Unmarking asks nothing — there is no date to give
   * for something that has not left.
   */
  const [shipDialog, setShipDialog] = useState<OverseasPurchaseOrder | null>(null);

  /**
   * Marking an order paid asks what paid it: which account the money left,
   * and at what rate. From Alipay (or any account in the order's currency) the
   * balance leaves in that currency and the rate sets what the order cost in
   * pesos; from a peso bank, balance × rate is what leaves the bank.
   */
  const [payDialog, setPayDialog] = useState<OverseasPurchaseOrder | null>(null);
  const [payAccountId, setPayAccountId] = useState("");
  const [payRate, setPayRate] = useState("");
  const NO_PAY_ACCOUNT = "__none";
  const payAccounts = useMemo(() => {
    const po = payDialog;
    if (!po) return [];
    // The order's own currency, or pesos — RMB cannot pay a USD order.
    return allCashAccounts
      .filter((a) => a.is_active && a.account_type !== "owner" && (a.currency === (po as any).currency || !isForeign(a)))
      .sort((a, b) => Number(isForeign(b)) - Number(isForeign(a)));
  }, [payDialog, allCashAccounts]);
  /** What the order's currency on hand cost on average: the rate offered as "current". */
  const heldRateFor = (accountId: string, cur: string) =>
    fxHoldings.find((h) => h.account.id === accountId)?.averageRate
    || fxHoldings.find((h) => h.account.currency === cur)?.averageRate
    || 0;
  const openPayFor = (po: OverseasPurchaseOrder) => {
    const cur = (po as any).currency as string;
    const preferred = (po as any).paid_from_account_id as string | null;
    const usable = allCashAccounts.filter((a) => a.is_active && a.account_type !== "owner" && (a.currency === cur || !isForeign(a)));
    const account = usable.find((a) => a.id === preferred) || usable.find((a) => a.currency === cur) || usable[0];
    const held = account && isForeign(account) ? heldRateFor(account.id, cur) : 0;
    setPayAccountId(account?.id || NO_PAY_ACCOUNT);
    setPayRate(String(held || Number(po.exchange_rate) || ""));
    setPayDialog(po);
  };
  const confirmPay = () => {
    const po = payDialog;
    if (!po) return;
    const rate = Number(payRate);
    if (!(rate > 0)) { toast.error("Enter the rate"); return; }
    statusMut.mutate({
      id: po.id,
      status: statusFromFlags(true, isShippedStatus(po.status)),
      paidFrom: payAccountId === NO_PAY_ACCOUNT ? null : payAccountId,
      rate,
    });
    setPayDialog(null);
  };
  const [shipEta, setShipEta] = useState("");

  /**
   * A month out, which is roughly how long a container takes — a starting
   * point to correct, not a claim. addMonths over adding 30 days so the date
   * lands on the same day of the month, and the 31st of a short month falls
   * back to its last day rather than overflowing into the next.
   */
  const defaultEta = () => format(addMonths(new Date(), 1), "yyyy-MM-dd");

  const toggleFlag = (po: OverseasPurchaseOrder, flag: "paid" | "shipped") => {
    const paid = isPaidStatus(po.status);
    const shipped = isShippedStatus(po.status);
    if (flag === "shipped" && !shipped) {
      // A date already on the order is better information than a guess.
      setShipEta(po.expected_delivery || defaultEta());
      setShipDialog(po);
      return;
    }
    if (flag === "paid" && !paid) {
      openPayFor(po);
      return;
    }
    const next = flag === "paid" ? statusFromFlags(!paid, shipped) : statusFromFlags(paid, !shipped);
    statusMut.mutate({ id: po.id, status: next });
  };

  const confirmShip = () => {
    if (!shipDialog) return;
    statusMut.mutate({
      id: shipDialog.id,
      status: statusFromFlags(isPaidStatus(shipDialog.status), true),
      // Left alone when the box is empty, so clearing it is not a side effect
      // of marking something shipped.
      expectedDelivery: shipEta || null,
    });
    setShipDialog(null);
  };


  const receivePo = orders.find((o) => o.id === receiveOpen) as (OverseasPurchaseOrder & EveronPoFields) | undefined;
  const forEveron = (pi: OverseasPurchaseOrderItem) => lineIsForEveron(receivePo, pi, receiveForEveron[pi.id]);
  /** What Everon will owe for what is being received now, in pesos. */
  const everonReceiving = receiveItems.filter(forEveron).reduce(
    (s, pi) => s + (receiveQtys[pi.id] || 0) * Number(pi.unit_cost || 0), 0,
  ) * (Number(receivePo?.exchange_rate) || 1);

  const receiveMut = useMutation({
    mutationFn: async (costs: ReceiptCostApiRow[] = []): Promise<{ costCount: number; costError: string | null; toEveron: boolean; toStock: boolean } | undefined> => {
      const itemsToReceive = Object.entries(receiveQtys)
        .filter(([, qty]) => qty > 0)
        .map(([poItemId, qty]) => {
          const pi = receiveItems.find((i) => i.id === poItemId);
          return {
            poItemId,
            itemId: pi?.item_id || null,
            quantity: qty,
            location: receiveLocations[poItemId] || "warehouse",
            forEveron: !!pi && forEveron(pi),
          };
        });
      if (itemsToReceive.length === 0) {
        toast.info("Enter a quantity for at least one item");
        return;
      }
      const po: any = (orders as any[]).find((o: any) => o.id === receiveOpen);
      const override = isAdmin && receiveBranchId && receiveBranchId !== po?.branch_id ? receiveBranchId : null;
      await receiveOverseasPO(receiveOpen!, itemsToReceive, receiveDate, override);
      const went = { toEveron: itemsToReceive.some((i) => i.forEveron), toStock: itemsToReceive.some((i) => !i.forEveron) };
      // The stock is in; a cost update that fails must not look like a failed
      // receipt, or it would be received a second time.
      try {
        return { costCount: await applyReceiptCosts(receiveOpen!, costs), costError: null, ...went };
      } catch (e: any) {
        return { costCount: 0, costError: e?.message || "unknown error", ...went };
      }
    },
    onSuccess: (res) => {
      if (!res) return;
      queryClient.invalidateQueries({ queryKey: ["overseas_pos"] });
      queryClient.invalidateQueries({ queryKey: ["overseas_po_items", receiveOpen] });
      queryClient.invalidateQueries({ queryKey: ["overseas_po_items_all"] });
      queryClient.invalidateQueries({ queryKey: ["last-overseas-costs"] });
      queryClient.invalidateQueries({ queryKey: ["items"] });
      queryClient.invalidateQueries({ queryKey: ["dashboard"] });
      setReceiveOpen(null);
      setReceiveQtys({});
      setUndoQtys({});
      setReceiveLocations({});
      setReceiveForEveron({});
      setReceiveDate(new Date().toISOString().split("T")[0]);
      setReceiveCostRows(null);
      if (res.toEveron) {
        queryClient.invalidateQueries({ queryKey: ["manual_receivables"] });
        queryClient.invalidateQueries({ queryKey: ["finance-summary"] });
      }
      if (res.costCount > 0) {
        queryClient.invalidateQueries({ queryKey: ["items-with-stock"] });
        queryClient.invalidateQueries({ queryKey: ["item_branch_stock"] });
        queryClient.invalidateQueries({ queryKey: ["item_cost_history"] });
        queryClient.invalidateQueries({ queryKey: ["overseas_po_item_costs"] });
      }
      if (res.costError) toast.error(`Items received, but costs were not updated: ${res.costError}`);
      else if (res.toEveron) toast.success(res.toStock
        ? "Items received. Everon's were added to Receivables, the rest to stock"
        : "Received for Everon and added to Receivables");
      else toast.success(res.costCount > 0
        ? `Items received; costs updated for ${res.costCount} item${res.costCount === 1 ? "" : "s"}`
        : "Items received and added to stock");
    },
    onError: (e: any) => toast.error(e.message),
  });

  /**
   * Confirm Receipt. Admins first see what each item's RMB and peso cost
   * would become; others (who do not see costs) receive straight away.
   */
  const startReceive = async () => {
    if (!isAdmin) { receiveMut.mutate([]); return; }
    const po: any = (orders as any[]).find((o: any) => o.id === receiveOpen);
    const branch = (receiveBranchId || po?.branch_id || null) as string | null;
    const receivingIds = [...new Set(
      (receiveItems as any[]).filter((pi) => pi.item_id && !forEveron(pi) && (receiveQtys[pi.id] || 0) > 0).map((pi) => pi.item_id as string),
    )];
    if (!po || receivingIds.length === 0) { receiveMut.mutate([]); return; }
    setPreparingCosts(true);
    try {
      const [stock, costing, cargo] = await Promise.all([
        getStockAndCost(receivingIds, branch),
        // Before the database has the table: nothing recorded yet.
        getPoItemCosts(po.id).catch(() => ({})),
        getPoCargo(po.id).catch(() => null),
      ]);
      const items: Record<string, any> = {};
      for (const pi of receiveItems as any[]) {
        if (!pi.item_id || !pi.items || items[pi.item_id]) continue;
        const it = pi.items;
        items[pi.item_id] = {
          rmbCost: Number(it.cost_price_rmb || 0),
          cargoPerUnit: it.cargo_cost_per_unit == null ? null : Number(it.cargo_cost_per_unit),
          currentCost: Number(stock[pi.item_id]?.cost ?? it.cost_price ?? 0),
          stockBefore: Number(stock[pi.item_id]?.qty || 0),
        };
      }
      const rows = buildReceiptCostRows({
        // Everon's goods don't join the stock here, so they don't move its cost.
        lines: (receiveItems as any[]).filter((pi) => !forEveron(pi)).map((pi) => ({
          itemId: pi.item_id,
          itemName: pi.items?.name || pi.item_name,
          qty: Number(pi.quantity || 0),
          received: Number(pi.received_quantity || 0),
          receiving: Number(receiveQtys[pi.id] || 0),
          unitCost: Number(pi.unit_cost || 0),
        })),
        items,
        costing,
        // Cargo applied before receipts were tracked costed the whole order.
        costedByCargo: !!cargo?.applied_at && Object.keys(costing).length === 0,
        currency: po.currency || "",
        rate: Number(po.exchange_rate || 1),
      });
      if (rows.length === 0) receiveMut.mutate([]);
      else setReceiveCostRows(rows);
    } catch (e: any) {
      toast.error(e?.message || "Could not load costs");
    } finally {
      setPreparingCosts(false);
    }
  };

  const undoMut = useMutation({
    mutationFn: async () => {
      const itemsToUndo = Object.entries(undoQtys)
        .filter(([, qty]) => qty > 0)
        .map(([poItemId, qty]) => {
          const pi = receiveItems.find((i) => i.id === poItemId);
          return { poItemId, itemId: pi?.item_id || null, quantity: qty };
        });
      if (itemsToUndo.length === 0) throw new Error("Enter quantities to undo");
      await unreceiveOverseasPO(receiveOpen!, itemsToUndo);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["overseas_pos"] });
      queryClient.invalidateQueries({ queryKey: ["overseas_po_items", receiveOpen] });
      queryClient.invalidateQueries({ queryKey: ["overseas_po_items_all"] });
      queryClient.invalidateQueries({ queryKey: ["last-overseas-costs"] });
      queryClient.invalidateQueries({ queryKey: ["items"] });
      queryClient.invalidateQueries({ queryKey: ["dashboard"] });
      setUndoQtys({});
      queryClient.invalidateQueries({ queryKey: ["manual_receivables"] });
      queryClient.invalidateQueries({ queryKey: ["finance-summary"] });
      toast.success("Receipt reversed");
    },
    onError: (e: any) => toast.error(e.message),
  });

  const openCreate = () => {
    setEditing(null);
    setSupplierId("");
    setStatus("unpaid");
    setOrderDate(new Date().toISOString().slice(0, 10));
    setExpectedDelivery("");
    setNotes("");
    setPaymentDueDate("");
    setLines([emptyLine()]);
    setCurrency("USD");
    setExchangeRate("1");
    setRateTyped(false);
    setPaidFromAccountId("");
    setBranchId(activeBranchId || "");
    setOpen(true);
  };

  const receiptLocked = !!editing && ["received", "partially_received"].includes(editing.status);
  const openEdit = async (po: OverseasPurchaseOrder) => {
    setEditing(po);
    setSupplierId(po.supplier_id || "");
    setStatus(po.status);
    setOrderDate(po.order_date || "");
    setExpectedDelivery(po.expected_delivery || "");
    setNotes(po.notes);
    setPaymentDueDate((po as any).payment_due_date || "");
    setCurrency(po.currency);
    setExchangeRate(String(po.exchange_rate));
    setRateTyped(false);
    setPaidFromAccountId((po as any).paid_from_account_id || "");
    setBranchId((po as any).branch_id || "");
    const poItems = await getOverseasPOItems(po.id);
    setLines(poItems.length > 0 ? poItems.map(i => ({ id: i.id, item_name: i.item_name, description: i.description, quantity: i.quantity, unit_cost: i.unit_cost, item_id: i.item_id || "" })) : [emptyLine()]);
    setOpen(true);
  };

  const handleSupplierChange = (id: string) => {
    setSupplierId(id);
    const sup = suppliers.find(s => s.id === id);
    if (sup) {
      setCurrency(sup.currency);
      setExchangeRate(String(sup.exchange_rate));
    }
  };

  const updateLine = (idx: number, field: keyof LineItem, value: string | number) => {
    setLines(lines.map((l, i) => i === idx ? { ...l, [field]: value } : l));
  };

  const openPreview = async (listed: OverseasPurchaseOrder) => {
    // Read the saved copy: the list may still hold the one from before an edit.
    const po = await freshDocumentRow("overseas_purchase_orders", listed);
    const poItems = await getOverseasPOItems(po.id);
    setPreviewData({
      type: "purchase_order",
      number: docNo(po.po_number),
      date: po.order_date || "",
      status: po.status,
      currencyCode: po.currency,
      currencySymbol: po.currency === "USD" ? "$" : "¥",
      notes: po.notes || "",
      recipientLabel: "Supplier",
      recipientName: po.overseas_suppliers?.name || "—",
      recipientContact: po.overseas_suppliers?.contact_person || undefined,
      recipientEmail: po.overseas_suppliers?.email || undefined,
      recipientPhone: po.overseas_suppliers?.phone || undefined,
      recipientAddress: po.overseas_suppliers?.address || undefined,
      extraFields: [
        { label: "Currency", value: po.currency },
        { label: "Exchange Rate", value: String(po.exchange_rate || 1) },
        ...(po.expected_delivery ? [{ label: "ETA", value: po.expected_delivery }] : []),
      ],
      items: poItems.map((item) => ({
        name: item.item_name || item.items?.name || "—",
        sku: item.items?.sku || undefined,
        quantity: Number(item.quantity || 0),
        unitPrice: Number(item.unit_cost || 0),
        total: Number(item.quantity || 0) * Number(item.unit_cost || 0),
      })),
      totalAmount: Number(po.total_amount || 0),
    });
    setPreviewOpen(true);
  };

  const addLine = () => setLines([...lines, emptyLine()]);
  const lineAdder = useLineAdder(addLine);
  const removeLine = (idx: number) => setLines(lines.filter((_, i) => i !== idx));

  const foreignTotal = lines.reduce((s, l) => s + (Number(l.quantity) || 0) * (Number(l.unit_cost) || 0), 0);
  const phpTotal = foreignTotal * (parseFloat(exchangeRate) || 0);
  const currencySymbol = currency === "USD" ? "$" : "¥";

  // For the PO links on Incoming Stock.
  const orderById = useMemo(() => new Map(orders.map((o) => [o.id, o])), [orders]);

  const incomingRows = useMemo<IncomingStockRow[]>(() => {
    const ordersById = new Map(orders.map((order) => [order.id, order]));

    return allPOItems.filter((item) => {
      if (!activeBranchId) return true;
      const po: any = ordersById.get(item.po_id);
      return po?.branch_id === activeBranchId;
    }).map((item) => {
      const po = ordersById.get(item.po_id);
      const orderedQuantity = Number(item.quantity || 0);
      const rawReceived = Number(item.received_quantity || 0);
      // A PO closed as "received" is done, even if its line items were never
      // ticked off individually — that happens when the status is set from the
      // edit dialog instead of the Receive flow. Without this, the leftover
      // quantities resurface here as phantom incoming stock.
      const poReceived = po?.status === "received";
      const receivedQuantity = poReceived ? orderedQuantity : rawReceived;
      const remainingQuantity = poReceived ? 0 : Math.max(0, orderedQuantity - rawReceived);
      const unitCost = Number(item.unit_cost || 0);
      const lineTotal = orderedQuantity * unitCost;
      const exchangeRate = Number(po?.exchange_rate || 1);

      return {
        id: item.id,
        po_id: item.po_id,
        po_number: docNo(po?.po_number) || "—",
        supplier_name: po?.overseas_suppliers?.name || "—",
        status: po?.status || "unpaid",
        currency: (po?.currency || "USD") as "USD" | "RMB",
        exchange_rate: exchangeRate,
        order_date: po?.order_date || "",
        expected_delivery: po?.expected_delivery || null,
        item_name: item.item_name,
        description: item.description || "",
        sku: item.items?.sku || "",
        ordered_quantity: orderedQuantity,
        received_quantity: receivedQuantity,
        remaining_quantity: remainingQuantity,
        unit_cost: unitCost,
        line_total: lineTotal,
        php_value: lineTotal * exchangeRate,
      };
    });
  }, [allPOItems, orders, activeBranchId]);

  const filteredIncomingRows = incomingRows.filter((row) => {
    const q = incomingSearch.trim().toLowerCase();
    const matchesSearch = !q || searchMatches(q, ...[
      row.po_number, docNo(row.po_number),
      row.supplier_name,
      row.item_name,
      row.description,
      row.sku,
      row.status,
      row.order_date,
      row.expected_delivery,
    ]);

    const matchesSupplier = incomingSupplierFilter === "all" || row.supplier_name === incomingSupplierFilter;
    const matchesReceipt =
      incomingReceiptFilter === "all" ||
      (incomingReceiptFilter === "incoming" && row.remaining_quantity > 0) ||
      (incomingReceiptFilter === "received" && row.remaining_quantity === 0) ||
      (incomingReceiptFilter === "partial" && row.received_quantity > 0 && row.remaining_quantity > 0) ||
      (incomingReceiptFilter === "unreceived" && row.received_quantity === 0);

    return matchesSearch && matchesSupplier && matchesReceipt;
  });

  const {
    sort: incomingSort,
    toggle: toggleIncomingSort,
    sorted: sortedIncomingRows,
  } = useSort<IncomingStockRow>(filteredIncomingRows, {
    po_number: (row) => row.po_number,
    supplier: (row) => row.supplier_name,
    product: (row) => row.item_name,
    sku: (row) => row.sku,
    ordered: (row) => row.ordered_quantity,
    received: (row) => row.received_quantity,
    remaining: (row) => row.remaining_quantity,
    unit_cost: (row) => row.unit_cost,
    line_total: (row) => row.line_total,
    php_value: (row) => row.php_value,
    order_date: (row) => row.order_date,
    expected_delivery: (row) => row.expected_delivery || "",
  });

  // Total value of items not yet received across POs that are NOT marked received (in PHP)
  const notReceivedPhpTotal = (() => {
    const openPos = new Map(branchOrders.filter((o: any) => o.status !== "received").map(o => [o.id, o.exchange_rate || 1]));
    let total = 0;
    for (const li of allPOItems) {
      const remaining = (li.quantity || 0) - (li.received_quantity || 0);
      if (remaining <= 0) continue;
      const rate = openPos.get(li.po_id);
      if (rate === undefined) continue;
      total += remaining * (li.unit_cost || 0) * rate;
    }
    return total;
  })();

  /**
   * The same figures for whatever the filters currently show.
   *
   * The headline total is deliberately "across all overseas POs" — it is the
   * money committed to suppliers, and narrowing a tab should not change it.
   * But a filtered view raises its own question: what are these orders worth,
   * and how much of them is still outstanding. Both are answered below the
   * headline, and only when a filter is actually narrowing anything.
   */
  const filteredTotals = useMemo(() => {
    const ids = new Set(filteredOrders.map((o: any) => o.id));
    const value = filteredOrders.reduce(
      (sum: number, o: any) => sum + Number(o.total_amount || 0) * Number(o.exchange_rate || 1),
      0,
    );

    const openRates = new Map(
      filteredOrders.filter((o: any) => o.status !== "received").map((o: any) => [o.id, o.exchange_rate || 1]),
    );
    let outstanding = 0;
    for (const li of allPOItems) {
      if (!ids.has(li.po_id)) continue;
      const remaining = (li.quantity || 0) - (li.received_quantity || 0);
      if (remaining <= 0) continue;
      const rate = openRates.get(li.po_id);
      if (rate === undefined) continue;
      outstanding += remaining * (li.unit_cost || 0) * rate;
    }
    return { value, outstanding };
  }, [filteredOrders, allPOItems]);

  const isNarrowed = filteredOrders.length !== branchOrders.length;

  const handleSubmit = () => {
    if (createMut.isPending || updateMut.isPending) return;
    if (editing) updateMut.mutate();
    else createMut.mutate();
  };

  /**
   * Row actions for one overseas PO. Shared by the desktop table and the
   * mobile card so behaviour cannot diverge between them.
   */
  const renderOverseasPOActions = (po: any) => (
    <>
                    <Button variant="ghost" size="icon" onClick={() => setViewPO(po)} className="h-7 w-7 rounded-md" title="View PO"><Eye className="h-3.5 w-3.5 text-muted-foreground" /></Button>
                    {po.status !== "received" && (
                      <Button
                        variant="ghost"
                        size="icon"
                        onClick={() => { setReceiveOpen(po.id); setReceiveBranchId((po as any).branch_id || activeBranchId || ""); setReceiveQtys({}); }}
                        className="h-7 w-7 rounded-md"
                        title="Receive items"
                      >
                        <PackageCheck className="h-3.5 w-3.5 text-success" />
                      </Button>
                    )}
                    {/* Deposits only make sense before the order is fully paid. */}
                    {isAdmin && ["unpaid", "draft", "sent", "shipped_not_paid"].includes(po.status) && (
                      <Button
                        variant="ghost"
                        size="icon"
                        onClick={() => openPay(po)}
                        className="h-7 w-7 rounded-md"
                        title={paidSoFar(po.id) > 0 ? "Down payments" : "Record down payment"}
                      >
                        <HandCoins className={`h-3.5 w-3.5 ${paidSoFar(po.id) > 0 ? "text-primary" : "text-muted-foreground"}`} />
                      </Button>
                    )}
                    {isAdmin && ["unpaid", "draft", "sent", "paid_not_shipped", "shipped_not_paid", "shipped"].includes(po.status) && (
                      <>
                        <Button
                          variant="ghost"
                          size="icon"
                          onClick={() => toggleFlag(po, "shipped")}
                          className="h-7 w-7 rounded-md"
                          title={isShippedStatus(po.status) ? "Unmark as shipped" : "Mark as shipped"}
                        >
                          <Truck className={`h-3.5 w-3.5 ${isShippedStatus(po.status) ? "text-success" : "text-muted-foreground"}`} />
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon"
                          onClick={() => toggleFlag(po, "paid")}
                          className="h-7 w-7 rounded-md"
                          title={isPaidStatus(po.status) ? "Unmark as paid" : "Mark as paid"}
                        >
                          <BadgeDollarSign className={`h-3.5 w-3.5 ${isPaidStatus(po.status) ? "text-success" : "text-muted-foreground"}`} />
                        </Button>
                      </>
                    )}
                    {/* Tracking is entered against the PO you are looking at,
                        rather than picked from a list of PO numbers later. */}
                    <Button
                      variant="ghost"
                      size="icon"
                      onClick={() => openTrackFor(po)}
                      className="h-7 w-7 rounded-md"
                      title={shipmentByPo.get(po.id) ? "Edit tracking" : "Add tracking"}
                    >
                      {/* A pin, not another truck: the truck beside it marks
                          the order shipped, and two of them read as one
                          button repeated. */}
                      <MapPin className={`h-3.5 w-3.5 ${shipmentByPo.get(po.id) ? "text-primary" : "text-muted-foreground"}`} />
                    </Button>
                    {/* Once received, cargo is the job left to do: a button of its own. */}
                    {isAdmin && po.status === "received" && (
                      <Button
                        variant="ghost"
                        size="icon"
                        onClick={() => setCargoPO(po)}
                        className="h-7 w-7 rounded-md"
                        title="Cargo & landed costs"
                        aria-label="Cargo & landed costs"
                      >
                        <Container className={`h-3.5 w-3.5 ${cargoAppliedAt.get(po.id) ? "text-success" : "text-muted-foreground"}`} />
                      </Button>
                    )}
                    {/* Used now and then, so they wait behind one button rather
                        than crowding the row. */}
                    {isAdmin && (
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <Button variant="ghost" size="icon" className="h-7 w-7 rounded-md" title="More actions" aria-label="More actions">
                            <MoreHorizontal className="h-3.5 w-3.5 text-muted-foreground" />
                          </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end">
                          <DropdownMenuItem onSelect={() => openPreview(po)}><FileDown className="mr-2 h-3.5 w-3.5" /> Preview & download PDF</DropdownMenuItem>
                          {isShippedStatus(po.status) && po.status !== "received" && (
                            <DropdownMenuItem onSelect={() => setCargoPO(po)}><Container className="mr-2 h-3.5 w-3.5" /> Cargo & landed costs</DropdownMenuItem>
                          )}
                          <DropdownMenuItem onSelect={() => openEdit(po)}><Pencil className="mr-2 h-3.5 w-3.5" /> Edit</DropdownMenuItem>
                          <DropdownMenuItem onSelect={() => setEveronPO(po)}>
                            <Send className="mr-2 h-3.5 w-3.5" />
                            {(po as OverseasPurchaseOrder & EveronPoFields).everon_po_number ? "Update in Everon" : "Send to Everon"}
                          </DropdownMenuItem>
                          <DropdownMenuSeparator />
                          <DropdownMenuItem className="text-destructive focus:text-destructive" onSelect={() => deleteMut.mutate(po.id)}><Trash2 className="mr-2 h-3.5 w-3.5" /> Delete</DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    )}
    </>
  );

  return (
    <div className="space-y-6">
        <div className="page-header mb-0">
          <h1 className="page-title">Overseas PO</h1>
          <p className="page-description"><BranchScope /> · {filteredOrders.length} order{filteredOrders.length !== 1 ? "s" : ""}{filteredOrders.length !== branchOrders.length ? ` (filtered from ${branchOrders.length})` : ""} • Stock added when marked received</p>
          {/* What the currency on hand actually cost, not a market rate — it is
              the figure an order should be valued at. */}
          {isAdmin && fxHoldings.length > 0 && (
            <div className="mt-1.5 flex flex-wrap items-center gap-2">
              {fxHoldings.map((h) => (
                <span
                  key={h.account.id}
                  className="inline-flex items-center gap-1.5 rounded-full border bg-muted/40 px-2.5 py-0.5 text-xs"
                  title={`${h.account.name}: ${foreignAmount(h.quantity, h.account.currency)} held, costing ${peso(h.phpCost)} — a weighted average of what you paid for it.`}
                >
                  <span className="text-muted-foreground">{h.account.currency}</span>
                  <span className="font-semibold tabular-nums">{peso(h.averageRate)}</span>
                  <span className="text-muted-foreground tabular-nums">
                    · {foreignAmount(h.quantity, h.account.currency)} on hand
                  </span>
                </span>
              ))}
            </div>
          )}
        </div>

      <Tabs defaultValue="orders" className="space-y-5">
        {/* Scrolls sideways on a phone instead of squeezing the labels. */}
        <div className="-mx-3 overflow-x-auto px-3 sm:mx-0 sm:px-0 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          <TabsList className="inline-flex w-max">
            <TabsTrigger value="orders">Purchase Orders</TabsTrigger>
            <TabsTrigger value="incoming">Incoming Stock</TabsTrigger>
            <TabsTrigger value="tracking">Tracking</TabsTrigger>
          </TabsList>
        </div>
        {/* Kept mounted (hidden) on the other tabs: the PO details and receive
            dialogs live here, and Incoming Stock opens them from its PO links. */}
        <TabsContent value="orders" forceMount className="space-y-5 mt-0 data-[state=inactive]:hidden">
      <div className="flex flex-wrap items-center justify-end gap-2">
          {isAdmin && selectedIds.size > 0 && (
            <>
              <BulkEditDialog
                selectedIds={Array.from(selectedIds)}
                entityLabel="overseas POs"
                fields={[
                  { key: "status", label: "Status", type: "select", options: [
                    { value: "unpaid", label: "Unpaid" },
                    { value: "paid_not_shipped", label: "Paid, Not Shipped" },
                    { value: "shipped_not_paid", label: "Shipped, Not Paid (Terms)" },
                    { value: "shipped", label: "Shipped" },
                    { value: "partially_received", label: "Partially Received" },
                    { value: "received", label: "Received" },
                  ]},
                  { key: "currency", label: "Currency", type: "select", options: [{ value: "USD", label: "USD" }, { value: "RMB", label: "RMB" }] },
                  { key: "exchange_rate", label: "Exchange Rate", type: "number", transform: v => parseFloat(v) || 1 },
                  { key: "order_date", label: "Date Ordered", type: "date" },
                  { key: "expected_delivery", label: "Estimated Date of Arrival", type: "date" },
                  { key: "notes", label: "Notes", type: "textarea" },
                ] as BulkField[]}
                updateOne={async (id, patch) => { await updateOverseasPurchaseOrder(id, patch as any); }}
                onSuccess={() => { queryClient.invalidateQueries({ queryKey: ["overseas_pos"] }); setSelectedIds(new Set()); }}
              />
              <Button variant="outline" size="sm" onClick={() => bulkEveronMut.mutate()} disabled={bulkEveronMut.isPending}>
                <Send className="h-4 w-4 mr-1" /> {bulkEveronMut.isPending ? "Sending…" : `Send ${selectedIds.size} to Everon`}
              </Button>
              <Button variant="destructive" size="sm" onClick={() => bulkDeleteMut.mutate()} disabled={bulkDeleteMut.isPending}>
                <Trash2 className="h-4 w-4 mr-1" /> Delete {selectedIds.size} selected
              </Button>
            </>
          )}
          {isAdmin && (
            <ExportButton
              data={orders}
              columns={{
                "PO #": (r: any) => docNo(r.po_number),
                "Order Date": (r: any) => r.order_date,
                "Supplier": (r: any) => r.overseas_suppliers?.name || "",
                "Status": (r: any) => r.status,
                "Currency": (r: any) => r.currency,
                "Exchange Rate": (r: any) => r.exchange_rate,
                "Expected Delivery": (r: any) => r.expected_delivery || "",
                "PO Total": (r: any) => r.total_amount,
                "Notes": (r: any) => r.notes || "",
              }}
              childItems={{
                table: "overseas_purchase_order_items",
                foreignKey: "po_id",
                select: "*, items(name, sku)",
                columns: {
                  "Item Name": (li: any) => li.item_name || li.items?.name || "",
                  "SKU": (li: any) => li.items?.sku || "",
                  "Description": (li: any) => li.description || "",
                  "Quantity": (li: any) => Number(li.quantity || 0),
                  "Received": (li: any) => Number(li.received_quantity || 0),
                  "Received Date": (li: any) => li.received_date || "",
                  "Unit Cost": (li: any) => Number(li.unit_cost || 0),
                  "Line Total": (li: any) => Number(li.quantity || 0) * Number(li.unit_cost || 0),
                },
              }}
              dateField={(r: any) => r.order_date || ""}
              fileName="Overseas_POs"
            />
          )}
          {isAdmin && (
            <Button variant="outline" onClick={() => setBulkUploadOpen(true)} className="rounded-lg h-9 px-4 text-sm font-medium">
              <Upload className="h-4 w-4 mr-1.5" /> Bulk Upload
            </Button>
          )}
          {isAdmin && (
            <Button onClick={openCreate} className="rounded-lg h-9 px-4 text-sm font-medium">
              <Plus className="h-4 w-4 mr-1.5" /> New Overseas PO
            </Button>
          )}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <div className="relative max-w-sm flex-1 min-w-[200px]">
          <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            placeholder="Search overseas POs..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="pl-9"
          />
        </div>
        <div className="-mx-3 w-[calc(100%+1.5rem)] overflow-x-auto px-3 sm:mx-0 sm:w-auto sm:px-0 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        <div className="inline-flex rounded-lg border bg-card p-0.5 whitespace-nowrap">
          {([
            { key: "all", label: `All (${branchOrders.length})` },
            { key: "not_shipped", label: `Not Shipped (${bucketCounts.not_shipped})` },
            { key: "incoming", label: `Incoming (${bucketCounts.incoming})` },
            { key: "received", label: `Received (${bucketCounts.received})` },
          ] as const).map((b) => (
            <button
              key={b.key}
              type="button"
              onClick={() => setStatusFilter(b.key as any)}
              className={`px-3 h-8 text-xs font-medium rounded-md transition-colors ${
                statusFilter === b.key
                  ? "bg-primary text-primary-foreground"
                  : "text-muted-foreground hover:bg-muted"
              }`}
            >
              {b.label}
            </button>
          ))}
        </div>
        </div>
      </div>

      <OverseasPOBulkUploadDialog
        open={bulkUploadOpen}
        onOpenChange={setBulkUploadOpen}
        onSuccess={() => {
          queryClient.invalidateQueries({ queryKey: ["overseas_pos"] });
          queryClient.invalidateQueries({ queryKey: ["overseas_po_items_all"] });
      queryClient.invalidateQueries({ queryKey: ["last-overseas-costs"] });
        }}
      />

      {/* Create / Edit Dialog */}
      <Dialog open={open} onOpenChange={(v) => { if (updateMut.isPending || createMut.isPending) return; setOpen(v); if (!v) setEditing(null); }}>
        <DialogContent className="sm:max-w-2xl max-h-[90vh] overflow-y-auto">
          <DialogHeader><DialogTitle className="text-lg">{editing ? "Edit Overseas PO" : "New Overseas PO"}</DialogTitle></DialogHeader>
          <div className="grid gap-4 pt-2">
            <div className="space-y-1.5">
              <Label className="text-xs font-medium">Branch <span className="text-destructive">*</span></Label>
              <Select value={branchId} onValueChange={setBranchId} disabled={!isAdmin && branches.length <= 1}>
                <SelectTrigger className="h-9"><SelectValue placeholder="Select destination branch..." /></SelectTrigger>
                <SelectContent>
                  {branches.map(b => (
                    <SelectItem key={b.id} value={b.id}>{b.branch_name} ({b.branch_code})</SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="text-[10px] text-muted-foreground">Stock from this PO will be received into the selected branch.</p>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label className="text-xs font-medium">Overseas Supplier</Label>
                <Select value={supplierId} onValueChange={handleSupplierChange}>
                  <SelectTrigger className="h-9"><SelectValue placeholder="Select supplier" /></SelectTrigger>
                  <SelectContent>
                    {suppliers.map(s => (
                      <SelectItem key={s.id} value={s.id}>{s.name} ({s.currency})</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1.5">
                <Label className="text-xs font-medium">Status</Label>
                {/*
                  A PO that has been received keeps its status here: changing it
                  would leave the received quantities and the stock in place.
                  Undo Receipt (box icon) is the way back, and it sets the status.
                */}
                <Select value={status} onValueChange={setStatus} disabled={receiptLocked}>
                  <SelectTrigger className="h-9"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="unpaid">Unpaid</SelectItem>
                    <SelectItem value="paid_not_shipped">Paid, Not Shipped</SelectItem>
                    <SelectItem value="shipped_not_paid">Shipped, Not Paid (Terms)</SelectItem>
                    <SelectItem value="shipped">Shipped</SelectItem>
                    {/*
                      Receipt statuses are set by the Receive flow, which also records
                      per-line received quantities and adds stock. Setting them here
                      would leave the line items untouched and the PO would resurface
                      as phantom incoming stock. They stay selectable only when the PO
                      already carries that status, so editing one does not reset it.
                    */}
                    {status === "partially_received" && (
                      <SelectItem value="partially_received">Partially Received</SelectItem>
                    )}
                    {status === "received" && <SelectItem value="received">Received</SelectItem>}
                  </SelectContent>
                </Select>
                {receiptLocked && (
                  <p className="text-[11px] text-muted-foreground">Received items are set by Receive. To go back, use Undo Receipt on the box icon.</p>
                )}
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label className="text-xs font-medium">Currency</Label>
                <Select value={currency} onValueChange={(v: "USD" | "RMB") => setCurrency(v)}>
                  <SelectTrigger className="h-9"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="USD">USD ($)</SelectItem>
                    <SelectItem value="RMB">RMB (¥)</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1.5">
                <Label className="text-xs font-medium">Exchange Rate to PHP</Label>
                <Input type="number" value={exchangeRate} onChange={e => { setExchangeRate(e.target.value); setRateTyped(true); }} className="h-9" />
                {currentRate > 0 && (
                  <p className="text-[11px] text-muted-foreground">
                    Your {currency} cost {peso(currentRate)} each.{" "}
                    {String(currentRate) !== exchangeRate && (
                      <button
                        type="button"
                        onClick={() => setExchangeRate(String(currentRate))}
                        className="font-medium text-primary underline hover:no-underline"
                      >
                        Use it
                      </button>
                    )}
                  </p>
                )}
              </div>
            </div>
            <div className="space-y-1.5">
              <Label className="text-xs font-medium">Paid From</Label>
              <Select value={paidFromAccountId || NO_ACCOUNT} onValueChange={(v) => setPaidFromAccountId(v === NO_ACCOUNT ? "" : v)}>
                <SelectTrigger className="h-9"><SelectValue placeholder="No account" /></SelectTrigger>
                <SelectContent>
                  <SelectItem value={NO_ACCOUNT}>No account — don't touch balances</SelectItem>
                  {payFromAccounts.map((a) => (
                    <SelectItem key={a.id} value={a.id}>
                      {a.name}{a.currency && a.currency !== "PHP" ? ` · ${a.currency}` : ""}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="text-[11px] text-muted-foreground">
                {paidFromAccountId
                  ? `Marking this paid withdraws ${Math.max(foreignTotal - (editing ? paidSoFar(editing.id) : 0), 0).toLocaleString()} ${currency} from this account${editing && paidSoFar(editing.id) > 0 ? " — the balance after down payments" : ""}, and sets the rate above to what that currency has cost.`
                  : "Without an account, marking this paid leaves every balance untouched."}
              </p>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label className="text-xs font-medium">Date Ordered</Label>
                <DateField value={orderDate} onChange={setOrderDate} />
              </div>
              <div className="space-y-1.5">
                <Label className="text-xs font-medium">Estimated Date of Arrival</Label>
                <DateField value={expectedDelivery} onChange={setExpectedDelivery} />
              </div>
            </div>
            {/* Separate from arrival: when the supplier ships first and expects
                the money later, that promise has its own date. */}
            <div className="space-y-1.5">
              <Label className="text-xs font-medium">Payment Due Date</Label>
              <DateField value={paymentDueDate} onChange={setPaymentDueDate} />
              <p className="text-[11px] text-muted-foreground">
                Optional. For orders shipped before they are paid for.
              </p>
            </div>

            {/* Line items */}
            <div>
              <div className="flex items-center justify-between mb-2">
                <Label className="text-xs font-medium">Items</Label>
                <Button variant="outline" size="sm" onClick={lineAdder.add} className="h-7 text-xs"><Plus className="h-3 w-3 mr-1" />Add Item</Button>
              </div>
               <div className="space-y-2" {...lineAdder.listProps}>
                 {lines.map((line, idx) => (
                   <div key={idx} {...dragLines.rowProps(idx)} className={cn("space-y-1 border rounded-md p-2 sm:border-0 sm:p-0", dragLines.rowClass(idx))}>
                     <div className="grid grid-cols-1 sm:grid-cols-[36px_1fr_84px_120px_96px] gap-2 sm:items-end">
                       {/* A number makes it possible to say "move line 3 up". */}
                       <DragHandle index={idx} {...dragLines.handleProps(idx)} className="sm:justify-end pb-2" />
                       <div className="space-y-1">
                         {idx === 0 && <Label className="text-[10px] text-muted-foreground hidden sm:block">Item (search by SKU)</Label>}
                         <ItemSearch
                           items={inventoryItems}
                           value={line.item_id}
                           customName={!line.item_id ? line.item_name : undefined}
                           allowCustom
                            onChange={(itemId, item, customName) => {
                              // Typed a name that isn't in inventory: keep it
                              // as the line's name rather than losing it.
                              if (!item) {
                                setLines(lines.map((l, i) => i === idx ? { ...l, item_id: "", item_name: customName || "" } : l));
                                return;
                              }
                              // What it cost last time, in this order's own
                              // currency, before the standing figure on the
                              // item — the price actually paid beats the price
                              // someone last maintained.
                              const last = lastCosts[lastOverseasCostKey(itemId, currency)]?.unitCost;
                              const rmb = Number((item as any)?.cost_price_rmb || 0);
                              const autoCost =
                                last && last > 0 ? last
                                : currency === "RMB" && rmb > 0 ? rmb
                                : undefined;
                              setLines(lines.map((l, i) => i === idx ? { ...l, item_id: itemId, item_name: item.name, ...(autoCost !== undefined && (!l.unit_cost || Number(l.unit_cost) === 0) ? { unit_cost: autoCost } : {}) } : l));
                            }}
                           placeholder="Search SKU or name..."
                         />
                       </div>
                       <div className="grid grid-cols-[1fr_1fr_auto] gap-2 sm:contents">
                         <div className="space-y-1">
                           {idx === 0 && <Label className="text-[10px] text-muted-foreground hidden sm:block">Qty</Label>}
                           <Input type="number" value={line.quantity} placeholder="Qty" onChange={e => updateLine(idx, "quantity", e.target.value === "" ? "" : (parseInt(e.target.value) || 0))} className="h-8 text-sm numeric-field" />
                         </div>
                         <div className="space-y-1">
                           {idx === 0 && <Label className="text-[10px] text-muted-foreground hidden sm:block">Unit Cost ({currencySymbol})</Label>}
                           <Input type="number" value={line.unit_cost} placeholder={`Cost (${currencySymbol})`} onChange={e => updateLine(idx, "unit_cost", e.target.value === "" ? "" : (parseFloat(e.target.value) || 0))} className="h-8 text-sm numeric-field" />
                         </div>
                         <div className="flex items-center gap-0.5 self-end">
                           <Button variant="ghost" size="icon" onClick={() => setLines(moveItem(lines, idx, idx - 1))} disabled={idx === 0} className="h-8 w-7" title="Move up"><ArrowUp className="h-3.5 w-3.5" /></Button>
                           <Button variant="ghost" size="icon" onClick={() => setLines(moveItem(lines, idx, idx + 1))} disabled={idx === lines.length - 1} className="h-8 w-7" title="Move down"><ArrowDown className="h-3.5 w-3.5" /></Button>
                           <Button variant="ghost" size="icon" onClick={() => removeLine(idx)} className="h-8 w-7" title="Remove line" disabled={lines.length === 1}>
                             <X className="h-3.5 w-3.5 text-muted-foreground" />
                           </Button>
                         </div>
                       </div>
                     </div>
                     {/* Where an auto-filled price came from, so it reads as a
                         suggestion to check rather than a number that appeared. */}
                     {(() => {
                       const last = line.item_id ? lastCosts[lastOverseasCostKey(line.item_id, currency)] : null;
                       if (!last) return null;
                       const matches = Math.abs(Number(line.unit_cost || 0) - last.unitCost) < 0.005;
                       return (
                         <p className="text-[11px] text-muted-foreground">
                           Last ordered at {currencySymbol}{last.unitCost.toLocaleString("en", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                           {" "}on {last.poNumber} ({last.orderDate})
                           {!matches && (
                             <button
                               type="button"
                               onClick={() => updateLine(idx, "unit_cost", last.unitCost)}
                               className="ml-1.5 font-medium text-primary underline hover:no-underline"
                             >
                               use it
                             </button>
                           )}
                         </p>
                       );
                     })()}
                     {/* What this line comes to, so the arithmetic is visible
                         rather than only in the total below. */}
                     {Number(line.quantity) > 0 && Number(line.unit_cost) > 0 && (
                       <p className="text-[11px] text-muted-foreground text-right tabular-nums">
                         {Number(line.quantity)} × {currencySymbol}{Number(line.unit_cost).toLocaleString("en", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ={" "}
                         <span className="font-medium text-foreground">
                           {currencySymbol}{(Number(line.quantity) * Number(line.unit_cost)).toLocaleString("en", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                         </span>
                       </p>
                     )}
                   </div>
                ))}
              </div>
              <Button variant="outline" size="sm" onClick={lineAdder.add} className="mt-2 h-8 w-full border-dashed text-xs text-muted-foreground"><Plus className="h-3 w-3 mr-1" />Add Item</Button>
            </div>

            {/* Totals */}
            <div className="rounded-lg bg-muted/50 p-3 space-y-1">
              <div className="flex justify-between text-sm">
                <span className="text-muted-foreground">Total ({currency})</span>
                <span className="font-medium">{currencySymbol}{foreignTotal.toLocaleString("en", { minimumFractionDigits: 2 })}</span>
              </div>
              <div className="flex justify-between text-sm">
                <span className="text-muted-foreground">Total (PHP) @ {exchangeRate}</span>
                <span className="font-semibold text-primary">{peso(phpTotal)}</span>
              </div>
            </div>

            <div className="space-y-1.5">
              <Label className="text-xs font-medium">Notes</Label>
              <Textarea value={notes} onChange={e => setNotes(e.target.value)} className="resize-none" rows={2} />
            </div>
            <Button onClick={handleSubmit} disabled={createMut.isPending || updateMut.isPending} className="mt-2 rounded-lg h-9">{editing ? (updateMut.isPending ? "Updating..." : "Update") : (createMut.isPending ? "Creating..." : "Create PO")}</Button>
          </div>
        </DialogContent>
      </Dialog>

      {/* View Dialog */}
      <Dialog open={!!payPO} onOpenChange={(o) => { if (!o) setPayPO(null); }}>
        <DialogContent className="sm:max-w-md max-h-[90vh] overflow-y-auto">
          <DialogHeader><DialogTitle className="text-lg">Down payments · {docNo(payPO?.po_number)}</DialogTitle></DialogHeader>
          {payPO && (() => {
            const sym = payPO.currency === "USD" ? "$" : "¥";
            const fmt = (n: number) => `${sym}${n.toLocaleString("en", { minimumFractionDigits: 2 })}`;
            const paid = paidSoFar(payPO.id);
            const balance = Math.max(payPO.total_amount - paid, 0);
            const rows = paymentsByPo.get(payPO.id) || [];
            const accounts = allCashAccounts.filter((a) => a.is_active && a.account_type !== "owner");
            const orderedAccounts = [
              ...accounts.filter((a) => a.currency === payPO.currency),
              ...accounts.filter((a) => a.currency !== payPO.currency),
            ];
            const accountName = (id: string | null) => accounts.find((a) => a.id === id)?.name || allCashAccounts.find((a) => a.id === id)?.name;
            return (
              <div className="space-y-4 pt-1">
                <div className="rounded-lg bg-muted/50 p-3 space-y-1 text-sm">
                  <div className="flex justify-between"><span>PO total</span><span className="font-medium">{fmt(payPO.total_amount)}</span></div>
                  <div className="flex justify-between"><span>Paid so far</span><span className="font-medium">{fmt(paid)}</span></div>
                  <div className="flex justify-between border-t pt-1"><span>Balance</span><span className="font-semibold">{fmt(balance)}</span></div>
                </div>

                {rows.length > 0 && (
                  <div className="space-y-1.5">
                    {rows.map((pmt) => (
                      <div key={pmt.id} className="flex items-center justify-between gap-2 rounded-md border px-3 py-2 text-sm">
                        <div className="min-w-0">
                          <div className="font-medium">{fmt(Number(pmt.amount))}</div>
                          <div className="text-[11px] text-muted-foreground truncate">
                            {pmt.payment_date} · {accountName(pmt.cash_account_id) || "No account"}{pmt.notes ? ` · ${pmt.notes}` : ""}
                          </div>
                        </div>
                        <Button
                          variant="ghost"
                          size="icon"
                          className="h-7 w-7 shrink-0"
                          title="Remove payment — puts the money back in the account"
                          disabled={payDeleteMut.isPending}
                          onClick={() => payDeleteMut.mutate(pmt.id)}
                        >
                          <Trash2 className="h-3.5 w-3.5 text-muted-foreground" />
                        </Button>
                      </div>
                    ))}
                  </div>
                )}

                <div className="grid grid-cols-2 gap-3">
                  <div className="space-y-1.5">
                    <Label className="text-xs font-medium">Amount ({payPO.currency})</Label>
                    <Input
                      type="number"
                      value={payForm.amount}
                      onChange={(e) => setPayForm({ ...payForm, amount: e.target.value })}
                      className="h-9"
                      placeholder={balance > 0 ? String(balance) : "0"}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label className="text-xs font-medium">Date</Label>
                    <DateField value={payForm.payment_date} onChange={(v) => setPayForm({ ...payForm, payment_date: v })} />
                  </div>
                </div>
                <div className="space-y-1.5">
                  <Label className="text-xs font-medium">Paid From</Label>
                  <Select value={payForm.cash_account_id || NO_ACCOUNT} onValueChange={(v) => setPayForm({ ...payForm, cash_account_id: v === NO_ACCOUNT ? "" : v })}>
                    <SelectTrigger className="h-9"><SelectValue placeholder="No account" /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value={NO_ACCOUNT}>No account — don't touch balances</SelectItem>
                      {orderedAccounts.map((a) => (
                        <SelectItem key={a.id} value={a.id}>
                          {a.name}{a.currency && a.currency !== "PHP" ? ` · ${a.currency}` : ""}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1.5">
                  <Label className="text-xs font-medium">Notes</Label>
                  <Input value={payForm.notes} onChange={(e) => setPayForm({ ...payForm, notes: e.target.value })} className="h-9" placeholder="e.g. 30% deposit" />
                </div>
                <p className="text-[11px] text-muted-foreground">
                  When you mark this PO paid, only the balance is withdrawn.
                </p>
                <Button
                  className="w-full h-9"
                  disabled={payCreateMut.isPending || !(parseFloat(payForm.amount) > 0)}
                  onClick={() => {
                    const amt = parseFloat(payForm.amount);
                    if (amt > balance + 0.005) { toast.error(`That is more than the ${fmt(balance)} balance`); return; }
                    payCreateMut.mutate();
                  }}
                >
                  {payCreateMut.isPending ? "Recording..." : "Record Payment"}
                </Button>
              </div>
            );
          })()}
        </DialogContent>
      </Dialog>

      <CargoCostDialog po={cargoPO} open={!!cargoPO} onOpenChange={(o) => { if (!o) setCargoPO(null); }} />
      <EveronSendDialog po={everonPO as any} onOpenChange={(o) => { if (!o) setEveronPO(null); }} />

      <Dialog open={!!viewPO} onOpenChange={() => setViewPO(null)}>
        {/* Full screen on a phone: the product list is the point of this view,
            and in a floating box it needed sideways swiping to read. */}
        <DialogContent className="flex flex-col gap-0 overflow-hidden sm:max-w-5xl h-[100dvh] max-h-[100dvh] rounded-none p-0 sm:h-auto sm:max-h-[90vh] sm:rounded-lg">
          {/* The order's details stay put at the top; only the products and
              what follows scroll beneath them. */}
          <div className="shrink-0 space-y-3 border-b px-4 pb-3 pt-4 sm:px-6 sm:pt-6">
          <DialogHeader className="text-left">
            <DialogTitle className="text-lg flex flex-wrap items-center gap-2 pr-6">
              PO {docNo(viewPO?.po_number)}
              {viewPO && <StatusBadge status={viewPO.status} context="overseas_po" />}
              {cargoTag(viewPO?.id)}
            </DialogTitle>
          </DialogHeader>
          {viewPO && (
            <>
              <div className="grid grid-cols-3 gap-x-3 gap-y-2 text-sm sm:grid-cols-5">
                <div><div className="text-xs text-muted-foreground">Supplier</div><div className="font-medium">{viewPO.overseas_suppliers?.name || "—"}</div></div>
                <div><div className="text-xs text-muted-foreground">Ordered</div><div className="font-medium">{viewPO.order_date ? new Date(viewPO.order_date).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }) : "—"}</div></div>
                <div>
                  <div className="text-xs text-muted-foreground">Arrival</div>
                  {(() => {
                    const a = arrivalFor(viewPO.id, viewPO.expected_delivery);
                    if (!a) return <div className="text-muted-foreground">—</div>;
                    const d = new Date(a.date).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
                    return a.confirmed ? <div className="font-medium text-success">✓ {d}</div> : <div className="font-medium">est. {d}</div>;
                  })()}
                </div>
                <div><div className="text-xs text-muted-foreground">Branch</div><div className="font-medium">{branchNameById.get((viewPO as any).branch_id) || "—"}</div></div>
                {isAdmin && <div><div className="text-xs text-muted-foreground">Currency · rate</div><div className="font-medium">{viewPO.currency} · {viewPO.exchange_rate}</div></div>}

                {(viewPO as any).payment_due_date && (() => {
                  const due = (viewPO as any).payment_due_date as string;
                  // Only unpaid orders can be late; once paid the date is history.
                  const overdue = !isPaidStatus(viewPO.status) && due < new Date().toISOString().slice(0, 10);
                  return (
                    <div>
                      <div className="text-xs text-muted-foreground">Payment due</div>
                      <div className={overdue ? "font-medium text-destructive" : "font-medium"}>
                        {new Date(due).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })}
                        {overdue && " · overdue"}
                      </div>
                    </div>
                  );
                })()}
              </div>

              {/* The next things done with an order, without closing this and
                  hunting for the row's icon. */}
              <div className="flex flex-wrap gap-2">
                {viewPO.status !== "received" && (
                  <Button size="sm" className="h-8 text-xs" onClick={() => { const po = viewPO; setViewPO(null); setReceiveOpen(po.id); setReceiveBranchId((po as any).branch_id || activeBranchId || ""); setReceiveQtys({}); }}>
                    <PackageCheck className="mr-1.5 h-3.5 w-3.5" /> Receive items
                  </Button>
                )}
                <Button size="sm" variant="outline" className="h-8 text-xs" onClick={() => openTrackFor(viewPO)}>
                  <MapPin className="mr-1.5 h-3.5 w-3.5" /> {shipmentByPo.get(viewPO.id) ? "Edit tracking" : "Add tracking"}
                </Button>
                {isAdmin && isShippedStatus(viewPO.status) && (
                  <Button variant="outline" size="sm" className="h-8 text-xs" onClick={() => setCargoPO(viewPO)}>
                    <Container className="mr-1.5 h-3.5 w-3.5" /> Cargo & landed costs
                  </Button>
                )}
              </div>
              {(() => {
                const ordered = viewItems.reduce((sum, item) => sum + Number(item.quantity || 0), 0);
                const received = viewItems.reduce((sum, item) => sum + Number(item.received_quantity || 0), 0);
                const remaining = viewItems.reduce((sum, item) => sum + Math.max(0, Number(item.quantity || 0) - Number(item.received_quantity || 0)), 0);
                return (
                  <div className="grid grid-cols-4 divide-x rounded-lg border bg-card text-center">
                    {[
                      ["Products", viewItems.length],
                      ["Ordered", ordered],
                      ["Received", received],
                      ["To come", remaining],
                    ].map(([label, value]) => (
                      <div key={label as string} className="px-2 py-1.5">
                        <div className="text-[11px] text-muted-foreground">{label}</div>
                        <div className="text-base font-semibold tabular-nums">{value}</div>
                      </div>
                    ))}
                  </div>
                );
              })()}
            </>
          )}
          </div>

          {viewPO && (
            <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-4 sm:px-6 sm:pb-6">
              {viewPO.notes && (
                <div className="rounded-lg border bg-muted/40 p-3">
                  <p className="text-xs font-medium text-muted-foreground">Notes</p>
                  {/* Kept as typed: these are usually short lists a line each. */}
                  <p className="mt-1 whitespace-pre-wrap text-sm">{viewPO.notes}</p>
                </div>
              )}
              <div className="rounded-lg border bg-card">
                <div className="border-b px-4 py-3">
                  <h3 className="text-sm font-semibold">Products</h3>
                </div>
                <OverseasPOItemsBreakdown items={viewItems as any} currency={viewPO.currency} exchangeRate={Number(viewPO.exchange_rate || 1)} isAdmin={isAdmin} />
              </div>

              {isAdmin && (
                <div className="rounded-lg bg-muted/50 p-3 space-y-1">
                  <div className="flex justify-between text-sm">
                    <span>Total ({viewPO.currency})</span>
                    <span className="font-medium">{viewPO.currency === "USD" ? "$" : "¥"}{viewPO.total_amount.toLocaleString("en", { minimumFractionDigits: 2 })}</span>
                  </div>
                  <div className="flex justify-between text-sm">
                    <span>Total (PHP)</span>
                    <span className="font-semibold text-primary">{peso(viewPO.total_amount * viewPO.exchange_rate)}</span>
                  </div>
                  {paidSoFar(viewPO.id) > 0 && (
                    <>
                      <div className="flex justify-between text-sm pt-1 border-t">
                        <span>Paid so far</span>
                        <span className="font-medium">{viewPO.currency === "USD" ? "$" : "¥"}{paidSoFar(viewPO.id).toLocaleString("en", { minimumFractionDigits: 2 })}</span>
                      </div>
                      <div className="flex justify-between text-sm">
                        <span>Balance</span>
                        {isPaidStatus(viewPO.status) ? (
                          <span className="font-medium text-success">Paid in full</span>
                        ) : (
                          <span className="font-medium">{viewPO.currency === "USD" ? "$" : "¥"}{foreignBalance(viewPO).toLocaleString("en", { minimumFractionDigits: 2 })}</span>
                        )}
                      </div>
                    </>
                  )}
                </div>
              )}

              {/* Supplier receipt (hard copy). Admins only: it shows what we
                  actually paid the supplier, which is the one number staff must
                  not see. The whole panel takes a paste, so a screenshot from a
                  chat thread can go straight in. */}
              {isAdmin && (
              <div
                className="rounded-lg border bg-card focus-within:ring-1 focus-within:ring-primary/40"
                onPaste={handleReceiptPaste}
                tabIndex={0}
              >
                <div className="border-b px-4 py-3 flex items-center justify-between gap-2">
                  <div>
                    <h3 className="text-sm font-semibold flex items-center gap-2"><FileText className="h-4 w-4" /> Supplier Receipt</h3>
                    <p className="text-xs text-muted-foreground">
                      Upload the receipt from the supplier (image or PDF), or click here and paste a screenshot.
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <label className="inline-flex">
                      <input
                        type="file"
                        accept="image/*,application/pdf"
                        className="hidden"
                        disabled={uploadingReceipt}
                        onChange={(e) => {
                          const f = e.target.files?.[0];
                          if (f) handleReceiptUpload(f);
                          e.target.value = "";
                        }}
                      />
                      <Button asChild size="sm" variant="outline" className="rounded-lg h-8 px-3 text-xs cursor-pointer" disabled={uploadingReceipt}>
                        <span><Upload className="h-3.5 w-3.5 mr-1.5" />{uploadingReceipt ? "Uploading..." : receiptPath ? "Replace" : "Upload"}</span>
                      </Button>
                    </label>
                    {receiptPath && (
                      <Button size="sm" variant="ghost" onClick={handleReceiptRemove} className="rounded-lg h-8 px-2 text-xs text-destructive hover:text-destructive">
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    )}
                  </div>
                </div>
                <div className="p-4">
                  {!receiptPath ? (
                    <div className="rounded-md border border-dashed px-3 py-6 text-xs text-muted-foreground flex items-center gap-2">
                      <ImageIcon className="h-4 w-4" />
                      {uploadingReceipt ? "Uploading..." : "No receipt yet — paste a screenshot here (Ctrl/Cmd+V) or use Upload."}
                    </div>
                  ) : receiptSignedUrl ? (
                    receiptPath.toLowerCase().endsWith(".pdf") ? (
                      <div className="space-y-2">
                        <iframe src={receiptSignedUrl} title="Receipt" className="w-full h-[480px] rounded border bg-background" />
                        <a href={receiptSignedUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-xs text-primary hover:underline">
                          <ExternalLink className="h-3 w-3" /> Open in new tab
                        </a>
                      </div>
                    ) : (
                      <a href={receiptSignedUrl} target="_blank" rel="noreferrer" className="block">
                        <img src={receiptSignedUrl} alt="Supplier receipt" className="max-h-[480px] rounded border bg-background" />
                      </a>
                    )
                  ) : (
                    <div className="text-xs text-muted-foreground py-4">Loading preview…</div>
                  )}
                </div>
              </div>
              )}
            </div>

          )}
        </DialogContent>
      </Dialog>

      {/* Marking an order paid: from which account, and at what rate. */}
      <Dialog open={!!payDialog} onOpenChange={(o) => { if (!o) setPayDialog(null); }}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="text-base">Mark {docNo(payDialog?.po_number)} as paid</DialogTitle>
          </DialogHeader>
          {payDialog && (() => {
            const cur = (payDialog as any).currency as string;
            const balance = Math.max(Number(payDialog.total_amount || 0) - paidSoFar(payDialog.id), 0);
            const account = allCashAccounts.find((a) => a.id === payAccountId);
            const foreignAcct = !!account && isForeign(account);
            const rate = Number(payRate) || 0;
            const held = heldRateFor(payAccountId, cur);
            const php = Math.round(balance * rate * 100) / 100;
            return (
              <div className="space-y-4">
                <div className="rounded-lg bg-muted/40 px-3 py-2 text-sm">
                  Balance to pay: <span className="font-semibold tabular-nums">{foreignAmount(balance, cur as any)}</span>
                  {paidSoFar(payDialog.id) > 0 && (
                    <span className="block text-[11px] text-muted-foreground">
                      after {foreignAmount(paidSoFar(payDialog.id), cur as any)} in down payments
                    </span>
                  )}
                </div>

                <div className="space-y-1.5">
                  <Label className="text-xs font-medium">Pay from</Label>
                  <Select
                    value={payAccountId}
                    onValueChange={(v) => {
                      setPayAccountId(v);
                      const a = allCashAccounts.find((x) => x.id === v);
                      // Switching to Alipay offers its own rate.
                      if (a && isForeign(a)) {
                        const h = heldRateFor(a.id, cur);
                        if (h > 0) setPayRate(String(h));
                      }
                    }}
                  >
                    <SelectTrigger className="h-9"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      {payAccounts.map((a) => (
                        <SelectItem key={a.id} value={a.id}>
                          {a.name}{isForeign(a) ? ` (${a.currency})` : ""}
                        </SelectItem>
                      ))}
                      <SelectItem value={NO_PAY_ACCOUNT}>No account — don't touch balances</SelectItem>
                    </SelectContent>
                  </Select>
                </div>

                <div className="space-y-1.5">
                  <Label className="text-xs font-medium">Rate (₱ per 1 {cur})</Label>
                  <div className="flex gap-2">
                    <Input type="number" min={0} step="any" inputMode="decimal" value={payRate} onChange={(e) => setPayRate(e.target.value)} className="h-9" />
                    {held > 0 && (
                      <Button type="button" variant="outline" className="h-9 shrink-0 text-xs" onClick={() => setPayRate(String(Math.round(held * 10000) / 10000))}>
                        Use current ({held.toFixed(2)})
                      </Button>
                    )}
                  </div>
                  <p className="text-[11px] text-muted-foreground">
                    {held > 0
                      ? `Current = what the ${cur} you hold cost on average.`
                      : `No ${cur} held to take a current rate from.`}
                  </p>
                </div>

                <div className="rounded-lg border px-3 py-2 text-sm">
                  {payAccountId === NO_PAY_ACCOUNT ? (
                    <span className="text-muted-foreground">No account balance changes. The order is valued at {foreignAmount(balance, cur as any)} × {rate || "—"} = <span className="font-medium text-foreground">{peso(php)}</span>.</span>
                  ) : foreignAcct ? (
                    <span>Takes <span className="font-semibold tabular-nums">{foreignAmount(balance, cur as any)}</span> out of {account?.name}. The order is valued at <span className="font-medium tabular-nums">{peso(php)}</span>.</span>
                  ) : (
                    <span>Takes <span className="font-semibold tabular-nums">{peso(php)}</span> out of {account?.name} ({foreignAmount(balance, cur as any)} × {rate || "—"}).</span>
                  )}
                </div>
              </div>
            );
          })()}
          <DialogFooter>
            <Button variant="outline" onClick={() => setPayDialog(null)}>Cancel</Button>
            <Button onClick={confirmPay} disabled={statusMut.isPending}>
              {statusMut.isPending ? "Saving..." : "Mark Paid"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Marking an order shipped, and the date it is expected to land. */}
      <Dialog open={!!shipDialog} onOpenChange={(o) => { if (!o) setShipDialog(null); }}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle className="text-base">Mark {docNo(shipDialog?.po_number)} as shipped</DialogTitle>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1.5">
              <Label className="text-xs font-medium">Estimated arrival</Label>
              <DateField value={shipEta} onChange={setShipEta} />
              <p className="text-[11px] text-muted-foreground">
                Starts a month out — change it to whatever the supplier says. Drives the
                ETA column and the incoming-stock view, and can be corrected later from
                the tracking pin.
              </p>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShipDialog(null)}>Cancel</Button>
            <Button onClick={confirmShip} disabled={statusMut.isPending}>
              {statusMut.isPending ? "Saving..." : "Mark Shipped"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Receive Dialog */}
      <Dialog open={!!receiveOpen} onOpenChange={() => { setReceiveOpen(null); setReceiveQtys({}); setUndoQtys({}); setReceiveLocations({}); setReceiveForEveron({}); setReceiveDate(new Date().toISOString().split("T")[0]); setReceiveCostRows(null); }}>
        <DialogContent className="max-w-2xl">
          <DialogHeader><DialogTitle className="text-lg">{receiveCostRows ? "Receive · update costs" : "Receive / Undo Items"}</DialogTitle></DialogHeader>
          {receiveCostRows ? (() => {
            const po: any = (orders as any[]).find((o: any) => o.id === receiveOpen);
            return (
              <ReceiptCostReview
                rows={receiveCostRows}
                currency={po?.currency || ""}
                rate={Number(po?.exchange_rate || 1)}
                pending={receiveMut.isPending}
                onBack={() => setReceiveCostRows(null)}
                onConfirm={(costs) => receiveMut.mutate(costs)}
              />
            );
          })() : (<>
          {(() => {
            const po: any = (orders as any[]).find((o: any) => o.id === receiveOpen);
            const originalBranch = branches.find(b => b.id === po?.branch_id);
            const changed = isAdmin && receiveBranchId && receiveBranchId !== po?.branch_id;
            return (
              <div className="rounded-md border bg-muted/40 p-3 space-y-2">
                <div className="text-xs text-muted-foreground">Receiving into branch</div>
                {isAdmin ? (
                  <Select value={receiveBranchId} onValueChange={setReceiveBranchId}>
                    <SelectTrigger className="h-9"><SelectValue placeholder="Select branch..." /></SelectTrigger>
                    <SelectContent>
                      {branches.map(b => (
                        <SelectItem key={b.id} value={b.id}>{b.branch_name} ({b.branch_code})</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                ) : (
                  <div className="text-sm font-semibold">{originalBranch ? `${originalBranch.branch_name} (${originalBranch.branch_code})` : "—"}</div>
                )}
                {changed && <p className="text-[11px] text-amber-600">Branch differs from PO's original ({originalBranch?.branch_code || "—"}). The PO's branch will be updated on confirm.</p>}
              </div>
            );
          })()}
          <div className="flex items-end gap-3">
            <div className="space-y-1.5 flex-1">
              <Label className="text-xs">Date Received</Label>
              <DateField value={receiveDate} onChange={setReceiveDate} />
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-9"
              onClick={() => {
                const next: Record<string, number> = {};
                receiveItems.forEach((pi: any) => {
                  const remaining = Math.max(0, pi.quantity - (pi.received_quantity || 0));
                  if (remaining > 0) next[pi.id] = remaining;
                });
                setReceiveQtys(next);
              }}
            >
              Fill Remaining
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">Enter a quantity in <span className="font-medium text-foreground">Receive</span> to add to inventory, or in <span className="font-medium text-foreground">Undo</span> to reverse a prior receipt (deducts inventory). Tick <span className="font-medium text-foreground">For Everon</span> for goods that are Everon's: they stay out of your inventory and go to Receivables instead.</p>
          <div className="grid grid-cols-[1fr_120px_80px_80px] gap-2 px-3 pb-1 text-[10px] font-medium uppercase text-muted-foreground">
            <span>Item</span>
            <span className="text-center">Location</span>
            <span className="text-center">Receive</span>
            <span className="text-center">Undo</span>
          </div>
          <div className="space-y-3 max-h-[50vh] overflow-y-auto">
            {receiveItems.length === 0 && (
              <p className="text-xs text-muted-foreground italic px-3">No line items on this PO.</p>
            )}
            {receiveItems.map((pi: any) => {
              const remaining = pi.quantity - (pi.received_quantity || 0);
              const isCustom = !pi.item_id;
              const isFull = remaining <= 0;
              const receivedQty = Number(pi.received_quantity || 0);
              const location = receiveLocations[pi.id] || "warehouse";
              const everon = forEveron(pi);
              return (
                <div key={pi.id} className="grid grid-cols-[1fr_120px_80px_80px] items-center gap-2 p-3 rounded-lg border bg-muted/30">
                  <div className="min-w-0">
                    <p className="text-sm font-medium truncate">{pi.items?.name || pi.item_name}</p>
                    <p className="text-xs text-muted-foreground">
                      {isCustom
                        ? `Custom item — not tracked in inventory · Ordered: ${pi.quantity} · Received: ${receivedQty}`
                        : `Ordered: ${pi.quantity} · Received: ${receivedQty} · Remaining: ${remaining}`}
                    </p>
                    {pi.received_date && (
                      <p className="text-[10px] text-muted-foreground mt-0.5">Last received: {new Date(pi.received_date).toLocaleDateString("en-US")}</p>
                    )}
                    <label
                      className={`mt-1 inline-flex items-center gap-1.5 text-xs ${receivedQty > 0 ? "text-muted-foreground" : "cursor-pointer"}`}
                      title={receivedQty > 0 ? "Part of this line is already received. Undo that first to change this." : undefined}
                    >
                      <Checkbox
                        className="h-3.5 w-3.5"
                        checked={everon}
                        disabled={receivedQty > 0}
                        onCheckedChange={(v) => setReceiveForEveron({ ...receiveForEveron, [pi.id]: v === true })}
                      />
                      For Everon
                    </label>
                  </div>
                  <Select
                    value={location}
                    onValueChange={(v) => setReceiveLocations({ ...receiveLocations, [pi.id]: v as "warehouse" | "store" })}
                    disabled={isCustom || isFull || everon}
                  >
                    <SelectTrigger className="h-9 text-sm"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="warehouse">Warehouse</SelectItem>
                      <SelectItem value="store">Store</SelectItem>
                    </SelectContent>
                  </Select>
                  <Input
                    type="number"
                    min={0}
                    max={remaining}
                    value={receiveQtys[pi.id] ?? ""}
                    disabled={isFull}
                    placeholder="0"
                    onChange={(e) => {
                      const v = parseInt(e.target.value);
                      const clamped = isNaN(v) ? 0 : Math.max(0, Math.min(v, remaining));
                      setReceiveQtys({ ...receiveQtys, [pi.id]: clamped });
                    }}
                    className="h-9 text-sm text-center"
                  />
                  <Input
                    type="number"
                    min={0}
                    max={receivedQty}
                    value={undoQtys[pi.id] || 0}
                    disabled={receivedQty <= 0 || (isCustom && !everon)}
                    placeholder="0"
                    onChange={(e) => {
                      const v = parseInt(e.target.value);
                      const clamped = isNaN(v) ? 0 : Math.max(0, Math.min(v, receivedQty));
                      setUndoQtys({ ...undoQtys, [pi.id]: clamped });
                    }}
                    className="h-9 text-sm text-center"
                  />
                </div>
              );
            })}
          </div>
          {everonReceiving > 0 && (
            <p className="text-xs text-muted-foreground">
              {isAdmin ? <><span className="font-medium text-foreground tabular-nums">{peso(everonReceiving)}</span> will be added to Receivables, owed by Everon.</> : "Everon's items will be added to Receivables."}
            </p>
          )}
          <div className="flex gap-2 mt-2">
            <Button onClick={startReceive} disabled={receiveMut.isPending || preparingCosts || Object.values(receiveQtys).every((v) => !v)} className="flex-1 rounded-lg h-9">{preparingCosts ? "Loading costs…" : "Confirm Receipt"}</Button>
            <Button variant="outline" onClick={() => undoMut.mutate()} disabled={undoMut.isPending || Object.values(undoQtys).every((v) => !v)} className="flex-1 rounded-lg h-9 border-destructive/40 text-destructive hover:bg-destructive/10 hover:text-destructive">Undo Receipt</Button>
          </div>
          </>)}
        </DialogContent>
      </Dialog>

      {isAdmin && (
        <div className="rounded-lg border bg-card p-4 space-y-3">
          <div className="flex items-center justify-between gap-3">
            <div>
              <p className="text-xs text-muted-foreground">Total Not Yet Received</p>
              <p className="text-xs text-muted-foreground mt-0.5">Value of outstanding items across {activeBranchId ? "this branch's" : "all"} overseas POs (PHP equivalent)</p>
            </div>
            <p className="text-2xl font-semibold text-primary tabular-nums">{peso(notReceivedPhpTotal)}</p>
          </div>

          {isNarrowed && (
            <div className="border-t pt-3 grid gap-2 sm:grid-cols-2">
              <div className="flex items-center justify-between gap-3">
                <p className="text-xs text-muted-foreground">
                  These {filteredOrders.length} order{filteredOrders.length === 1 ? "" : "s"} — order value
                </p>
                <p className="text-sm font-semibold tabular-nums">{peso(filteredTotals.value)}</p>
              </div>
              <div className="flex items-center justify-between gap-3">
                <p className="text-xs text-muted-foreground">…of which not yet received</p>
                <p className="text-sm font-semibold tabular-nums text-primary">{peso(filteredTotals.outstanding)}</p>
              </div>
            </div>
          )}
        </div>
      )}

      <div className="data-table-wrapper">
        {/* Phones get stacked cards; the eleven-column table below pushes amount
            and ETA off-screen on a narrow display. */}
        <div className="md:hidden space-y-2 p-2">
          {isLoading ? (
            <div className="h-32 flex items-center justify-center">
              <div className="h-5 w-5 border-2 border-primary border-t-transparent rounded-full animate-spin" />
            </div>
          ) : sortedOrders.length === 0 ? (
            <div className="empty-state"><ShoppingCart className="empty-state-icon" /><p className="text-sm">No overseas purchase orders yet</p></div>
          ) : (
            sortedOrders.map((po) => {
              const poItems = itemsByPo.get(po.id) || [];
              const totalItems = poItems.length;
              const fullyReceived = poItems.filter((i) => (i.received_quantity || 0) >= i.quantity).length;
              const partialItems = poItems.filter((i) => (i.received_quantity || 0) > 0 && (i.received_quantity || 0) < i.quantity).length;
              const totalOrderedQty = poItems.reduce((s, i) => s + (i.quantity || 0), 0);
              const totalReceivedQty = poItems.reduce((s, i) => s + (i.received_quantity || 0), 0);
              return (
                <OverseasPOMobileCard
                  key={po.id}
                  po={po}
                  branchName={branchNameById.get((po as any).branch_id) || ""}
                  arrival={arrivalFor(po.id, po.expected_delivery)}
                  isAdmin={isAdmin}
                  selected={selectedIds.has(po.id)}
                  onToggleSelect={() => toggleOne(po.id)}
                  actions={renderOverseasPOActions(po)}
                  cargoTag={<>{cargoTag(po.id)}{everonTag(po)}</>}
                  onOpen={() => setViewPO(po)}
                  balanceLeft={paidSoFar(po.id) > 0 && !isPaidStatus(po.status) ? phpBalance(po) : null}
                  renderDetails={() => <OverseasPOLinesPanel items={poItems} currency={po.currency} isAdmin={isAdmin} />}
                  itemsSummary={
                    totalItems === 0 ? "—" : (
                      <>
                        {fullyReceived}/{totalItems} items
                        {partialItems > 0 && <span className="text-warning"> · {partialItems} partial</span>}
                        <span className="tabular-nums"> · {totalReceivedQty}/{totalOrderedQty} qty</span>
                      </>
                    )
                  }
                />
              );
            })
          )}
        </div>

        <Table className="hidden md:table">
          <TableHeader>
            <TableRow>
              <TableHead className="w-8 px-1" />
              {isAdmin && <TableHead className="w-10"><Checkbox checked={filteredOrders.length > 0 && filteredOrders.every((o) => selectedIds.has(o.id))} onCheckedChange={toggleAll} /></TableHead>}
              <SortableHeader sortKey="po_number" label="PO #" sort={sort} onToggle={toggle} />
              <SortableHeader sortKey="supplier" label="Supplier" sort={sort} onToggle={toggle} />
              <SortableHeader sortKey="branch" label="Branch" sort={sort} onToggle={toggle} />
              <SortableHeader sortKey="status" label="Status" sort={sort} onToggle={toggle} />
              <SortableHeader sortKey="eta" label="ETA" sort={sort} onToggle={toggle} />
              <TableHead className="text-xs">Items</TableHead>
              {isAdmin && <SortableHeader sortKey="currency" label="Currency" sort={sort} onToggle={toggle} />}
              {isAdmin && <SortableHeader sortKey="total_amount" label="Amount" sort={sort} onToggle={toggle} align="right" />}
              {isAdmin && <SortableHeader sortKey="php_total" label="PHP Equiv." sort={sort} onToggle={toggle} align="right" />}
              <TableHead className="text-xs text-right w-28">Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {isLoading ? (
              <TableRow><TableCell colSpan={12} className="h-32 text-center"><div className="flex justify-center"><div className="h-5 w-5 border-2 border-primary border-t-transparent rounded-full animate-spin" /></div></TableCell></TableRow>
            ) : sortedOrders.length === 0 ? (
              <TableRow><TableCell colSpan={12}><div className="empty-state"><ShoppingCart className="empty-state-icon" /><p className="text-sm">No overseas purchase orders yet</p></div></TableCell></TableRow>
            ) : sortedOrders.map(po => {
              const arrival = arrivalFor(po.id, po.expected_delivery);
              const poItems = itemsByPo.get(po.id) || [];
              const totalItems = poItems.length;
              const fullyReceived = poItems.filter((i) => (i.received_quantity || 0) >= i.quantity).length;
              const partialItems = poItems.filter((i) => (i.received_quantity || 0) > 0 && (i.received_quantity || 0) < i.quantity).length;
              const totalOrderedQty = poItems.reduce((s, i) => s + (i.quantity || 0), 0);
              const totalReceivedQty = poItems.reduce((s, i) => s + (i.received_quantity || 0), 0);
              const open = expandedIds.has(po.id);
              return (
              <Fragment key={po.id}>
              <TableRow className={cn(selectedIds.has(po.id) ? "bg-muted/40" : "hover:bg-muted/30", open && "border-b-0")}>
                <TableCell className="w-8 px-1"><ExpandToggle open={open} onToggle={() => setExpandedIds((s) => toggleInSet(s, po.id))} label="items" /></TableCell>
                {isAdmin && <TableCell><Checkbox checked={selectedIds.has(po.id)} onCheckedChange={() => toggleOne(po.id)} /></TableCell>}
                <TableCell className="font-medium text-sm tabular-nums">
                  <button type="button" onClick={() => setViewPO(po)} className="text-primary hover:underline">{docNo(po.po_number)}</button>
                </TableCell>
                <TableCell className="text-sm">{po.overseas_suppliers?.name || "—"}</TableCell>
                <TableCell className="text-sm whitespace-nowrap">{branchNameById.get((po as any).branch_id) || "—"}</TableCell>
                <TableCell>
                  <div className="flex flex-wrap items-center gap-1">
                    <StatusBadge status={po.status} context="overseas_po" />
                    {cargoTag(po.id)}
                    {everonTag(po)}
                  </div>
                </TableCell>
                <TableCell className="text-sm whitespace-nowrap">
                  {arrival ? (
                    arrival.confirmed ? (
                      <span className="text-success font-medium">
                        ✓ {new Date(arrival.date).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })}
                      </span>
                    ) : (
                      <span className="text-muted-foreground" title="Estimated — not yet confirmed as arrived">
                        est. {new Date(arrival.date).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })}
                      </span>
                    )
                  ) : (
                    <span className="text-muted-foreground">—</span>
                  )}
                </TableCell>
                <TableCell className="text-sm whitespace-nowrap">
                  {totalItems === 0 ? (
                    <span className="text-muted-foreground">—</span>
                  ) : (
                    <div className="flex flex-col gap-0.5">
                      <span className="text-xs font-medium">
                        {fullyReceived}/{totalItems} items
                        {partialItems > 0 && <span className="text-warning"> · {partialItems} partial</span>}
                      </span>
                      <span className="text-[11px] text-muted-foreground tabular-nums">
                        {totalReceivedQty}/{totalOrderedQty} qty
                      </span>
                    </div>
                  )}
                </TableCell>
                {isAdmin && (
                  <TableCell className="text-sm">
                    <span className="inline-flex items-center rounded-md bg-accent px-2 py-0.5 text-xs font-medium">
                      {po.currency === "USD" ? "$ USD" : "¥ RMB"}
                    </span>
                  </TableCell>
                )}
                {isAdmin && (
                  <TableCell className="text-sm text-right tabular-nums">
                    {po.currency === "USD" ? "$" : "¥"}{po.total_amount.toLocaleString("en", { minimumFractionDigits: 2 })}
                  </TableCell>
                )}
                {isAdmin && (
                  <TableCell className="text-sm text-right tabular-nums text-primary">
                    {peso(po.total_amount * po.exchange_rate)}
                    {paidSoFar(po.id) > 0 && !isPaidStatus(po.status) && (
                      <div className="text-[11px] text-muted-foreground font-sans">{peso(phpBalance(po))} left</div>
                    )}
                  </TableCell>
                )}
                <TableCell className="text-right">
                  <div className="flex justify-end gap-0.5">
                    {renderOverseasPOActions(po)}
                  </div>
                </TableCell>
              </TableRow>
              {open && (
                <TableRow className="bg-muted/20 hover:bg-muted/20">
                  <TableCell colSpan={isAdmin ? 12 : 8} className="pt-0 pl-12">
                    <OverseasPOLinesPanel items={poItems} currency={po.currency} isAdmin={isAdmin} />
                  </TableCell>
                </TableRow>
              )}
              </Fragment>
              );
            })}
          </TableBody>
        </Table>
      </div>

      <DocumentPreview open={previewOpen} onClose={() => setPreviewOpen(false)} data={previewData} />
        </TabsContent>
        <TabsContent value="incoming" className="mt-0">
      <section className="space-y-4">
        {/* One row of filters, no labels: the placeholders say what they are. */}
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-[minmax(220px,1fr)_200px_190px]">
          <div className="relative col-span-2 sm:col-span-1">
            <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              placeholder="Search product, SKU or PO..."
              value={incomingSearch}
              onChange={(e) => setIncomingSearch(e.target.value)}
              className="pl-9 h-9"
            />
          </div>
          <Select value={incomingSupplierFilter} onValueChange={setIncomingSupplierFilter}>
            <SelectTrigger className="h-9" aria-label="Supplier">
              <SelectValue placeholder="All suppliers" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All suppliers</SelectItem>
              {suppliers.map((supplier) => (
                <SelectItem key={supplier.id} value={supplier.name}>{supplier.name}</SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select value={incomingReceiptFilter} onValueChange={setIncomingReceiptFilter}>
            <SelectTrigger className="h-9" aria-label="Receiving status">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="incoming">Still incoming</SelectItem>
              <SelectItem value="all">All ordered items</SelectItem>
              <SelectItem value="partial">Partially received</SelectItem>
              <SelectItem value="unreceived">Not yet received</SelectItem>
              <SelectItem value="received">Fully received</SelectItem>
            </SelectContent>
          </Select>
        </div>

        {/* Totals for what the filters show, in one strip. */}
        {(() => {
          const ordered = filteredIncomingRows.reduce((sum, row) => sum + row.ordered_quantity, 0);
          const received = filteredIncomingRows.reduce((sum, row) => sum + row.received_quantity, 0);
          const remaining = filteredIncomingRows.reduce((sum, row) => sum + row.remaining_quantity, 0);
          const cells: [string, string][] = [
            ["Products", String(filteredIncomingRows.length)],
            ["Ordered", ordered.toLocaleString()],
            ["Received", received.toLocaleString()],
            ["To come", remaining.toLocaleString()],
          ];
          if (isAdmin) cells.push(["PHP value", peso(filteredIncomingRows.reduce((sum, row) => sum + row.php_value, 0))]);
          return (
            <div className={cn("grid divide-x rounded-lg border bg-card text-center", isAdmin ? "grid-cols-2 sm:grid-cols-5 [&>*:nth-child(n+3)]:border-t sm:[&>*:nth-child(n+3)]:border-t-0" : "grid-cols-4")}>
              {cells.map(([label, value]) => (
                <div key={label} className={cn("px-2 py-2.5", label === "PHP value" && "col-span-2 sm:col-span-1")}>
                  <div className="text-xs text-muted-foreground">{label}</div>
                  <div className={cn("text-lg font-semibold tabular-nums", label === "PHP value" && "text-primary")}>{value}</div>
                </div>
              ))}
            </div>
          );
        })()}

        {(() => {
          const today = new Date().toISOString().slice(0, 10);
          const eta = (row: IncomingStockRow) => {
            const a = arrivalFor(row.po_id, row.expected_delivery);
            if (!a) return { node: <span className="text-muted-foreground">—</span>, late: false };
            const d = new Date(a.date).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
            // Late: the estimate has passed and goods are still to come.
            const late = !a.confirmed && a.date < today && row.remaining_quantity > 0;
            return {
              late,
              node: a.confirmed
                ? <span className="text-success">✓ {d}</span>
                : <span className={late ? "font-medium text-destructive" : undefined}>est. {d}{late && " · late"}</span>,
            };
          };
          const poLink = (row: IncomingStockRow) => {
            const po = orderById.get(row.po_id);
            return po ? (
              <button type="button" onClick={() => setViewPO(po)} className="font-medium tabular-nums text-primary hover:underline">{row.po_number}</button>
            ) : (
              <span className="font-medium tabular-nums">{row.po_number}</span>
            );
          };
          const empty = (
            <div className="empty-state">
              <ShoppingCart className="empty-state-icon" />
              <p className="text-sm">No ordered products match your filters</p>
            </div>
          );
          return (
            <>
              {/* Phones: a card per product line. */}
              <div className="md:hidden space-y-2">
                {sortedIncomingRows.length === 0 ? empty : sortedIncomingRows.map((row) => {
                  const e = eta(row);
                  return (
                    <div key={row.id} className={cn("rounded-lg border bg-card p-3 space-y-2", e.late && "border-destructive/40")}>
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0">
                          <div className="text-sm font-semibold leading-snug">{row.item_name}</div>
                          <div className="text-[11px] text-muted-foreground">{row.sku || "No SKU"}{row.description ? ` · ${row.description}` : ""}</div>
                        </div>
                        {isAdmin && <div className="shrink-0 text-right text-sm font-semibold tabular-nums text-primary">{peso(row.php_value)}</div>}
                      </div>
                      <div className="flex items-end justify-between gap-3">
                        <ReceivedProgress received={row.received_quantity} ordered={row.ordered_quantity} />
                        <div className="text-right text-xs">
                          {row.remaining_quantity > 0
                            ? <div className="font-semibold tabular-nums">{row.remaining_quantity} to come</div>
                            : <div className="font-medium text-success">All received</div>}
                          <div>{e.node}</div>
                        </div>
                      </div>
                      <div className="flex items-center justify-between gap-2 border-t pt-2 text-xs">
                        {poLink(row)}
                        <span className="truncate text-muted-foreground">{row.supplier_name}</span>
                      </div>
                    </div>
                  );
                })}
              </div>

              <div className="data-table-wrapper hidden md:block">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <SortableHeader sortKey="po_number" label="PO" sort={incomingSort} onToggle={toggleIncomingSort} />
                      <SortableHeader sortKey="product" label="Product" sort={incomingSort} onToggle={toggleIncomingSort} />
                      <SortableHeader sortKey="received" label="Received" sort={incomingSort} onToggle={toggleIncomingSort} />
                      <SortableHeader sortKey="remaining" label="To come" sort={incomingSort} onToggle={toggleIncomingSort} align="right" />
                      {isAdmin && <SortableHeader sortKey="unit_cost" label="Unit cost" sort={incomingSort} onToggle={toggleIncomingSort} align="right" />}
                      {isAdmin && <SortableHeader sortKey="php_value" label="PHP value" sort={incomingSort} onToggle={toggleIncomingSort} align="right" />}
                      <SortableHeader sortKey="expected_delivery" label="ETA" sort={incomingSort} onToggle={toggleIncomingSort} />
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {sortedIncomingRows.length === 0 ? (
                      <TableRow><TableCell colSpan={isAdmin ? 7 : 5}>{empty}</TableCell></TableRow>
                    ) : sortedIncomingRows.map((row) => {
                      const e = eta(row);
                      return (
                        <TableRow key={row.id}>
                          <TableCell className="text-sm">
                            {poLink(row)}
                            <div className="text-[11px] text-muted-foreground">{row.supplier_name}</div>
                          </TableCell>
                          <TableCell>
                            <div className="min-w-[180px]">
                              <p className="text-sm font-medium">{row.item_name}</p>
                              <p className="text-[11px] text-muted-foreground">
                                <span className="tabular-nums">{row.sku || "No SKU"}</span>{row.description ? ` · ${row.description}` : ""}
                              </p>
                            </div>
                          </TableCell>
                          <TableCell><ReceivedProgress received={row.received_quantity} ordered={row.ordered_quantity} /></TableCell>
                          <TableCell className={cn("text-sm text-right tabular-nums", row.remaining_quantity > 0 ? "font-semibold" : "text-muted-foreground")}>{row.remaining_quantity}</TableCell>
                          {isAdmin && (
                            <TableCell className="text-sm text-right tabular-nums">
                              {row.currency === "USD" ? "$" : "¥"}{row.unit_cost.toLocaleString("en", { minimumFractionDigits: 2 })}
                            </TableCell>
                          )}
                          {isAdmin && <TableCell className="text-sm text-right tabular-nums text-primary">{peso(row.php_value)}</TableCell>}
                          <TableCell className="text-sm whitespace-nowrap">{e.node}</TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              </div>
            </>
          );
        })()}
      </section>
        </TabsContent>

        <TabsContent value="tracking" className="mt-0">
          <section className="space-y-4">
            <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
              <div>
                <h2 className="text-lg font-semibold">Tracking</h2>
                <p className="text-sm text-muted-foreground">
                  {trackingRows.length} shipment{trackingRows.length === 1 ? "" : "s"} · warehouse receipt to arrival
                </p>
              </div>
              <div className="flex items-center gap-2">
                <div className="relative flex-1 sm:w-[240px] sm:flex-none">
                  <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                  <Input
                    placeholder="Search tracking, PO, supplier..."
                    value={trackSearch}
                    onChange={(e) => setTrackSearch(e.target.value)}
                    className="pl-9"
                  />
                </div>
                <Select value={trackStatusFilter} onValueChange={(v) => setTrackStatusFilter(v as typeof trackStatusFilter)}>
                  <SelectTrigger className="h-9 w-[150px] shrink-0"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">All statuses</SelectItem>
                    {Object.entries(TRACKING_STATUS_LABELS).map(([value, label]) => (
                      <SelectItem key={value} value={value}>{label} only</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Button onClick={() => openTrackCreate()} className="rounded-lg h-9 px-4 text-sm font-medium shrink-0">
                  <Plus className="h-4 w-4 mr-1.5" /> Add Tracking
                </Button>
              </div>
            </div>

            {/* Phones get stacked cards; the eight-column table below hides the
                two dates this tab exists to show. */}
            <div className="md:hidden space-y-2">
              {trackingRows.length === 0 ? (
                <div className="rounded-lg border bg-card">
                  <div className="empty-state"><Truck className="empty-state-icon" /><p className="text-sm">No shipments tracked yet</p></div>
                </div>
              ) : (
                trackingRows.map(({ shipment: s, po_number, supplier }) => (
                  <div key={s.id} className="rounded-lg border bg-card p-3">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <div className="truncate tabular-nums text-xs font-semibold">{s.tracking_number || "—"}</div>
                        <div className="mt-0.5 truncate text-xs text-muted-foreground">
                          {po_number} · {supplier}
                        </div>
                      </div>
                      <TrackingStatusBadge status={s.status} />
                    </div>
                    <div className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 text-[11px]">
                      <div>
                        <div className="text-muted-foreground">In China warehouse</div>
                        <div className="font-medium">{s.warehouse_received_date || "—"}</div>
                      </div>
                      <div>
                        <div className="text-muted-foreground">Expected arrival</div>
                        <div className="font-medium">{s.estimated_arrival || "—"}</div>
                      </div>
                    </div>
                    <div className="mt-2 flex items-center justify-between gap-2 border-t pt-2">
                      <span className="text-[11px] text-muted-foreground">
                        {s.actual_arrival ? `Arrived ${s.actual_arrival}` : s.shipping_method || "—"}
                      </span>
                      <div className="flex shrink-0 gap-0.5">
                        <Button variant="ghost" size="icon" onClick={() => openTrackEdit(s)} className="h-8 w-8 rounded-md" aria-label="Edit">
                          <Pencil className="h-3.5 w-3.5 text-muted-foreground" />
                        </Button>
                        <Button variant="ghost" size="icon" onClick={() => trackDeleteMut.mutate(s.id)} className="h-8 w-8 rounded-md" aria-label="Delete">
                          <Trash2 className="h-3.5 w-3.5 text-muted-foreground" />
                        </Button>
                      </div>
                    </div>
                  </div>
                ))
              )}
            </div>

            <div className="data-table-wrapper hidden md:block">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="text-xs">Tracking #</TableHead>
                    <TableHead className="text-xs">PO #</TableHead>
                    <TableHead className="text-xs">Supplier</TableHead>
                    <TableHead className="text-xs">Method</TableHead>
                    <TableHead className="text-xs">In China Warehouse</TableHead>
                    <TableHead className="text-xs">Expected Arrival</TableHead>
                    <TableHead className="text-xs">Arrived</TableHead>
                    <TableHead className="text-xs">Status</TableHead>
                    <TableHead className="text-xs text-right w-24">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {trackingRows.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={9}>
                        <div className="empty-state"><Truck className="empty-state-icon" /><p className="text-sm">No shipments tracked yet</p></div>
                      </TableCell>
                    </TableRow>
                  ) : trackingRows.map(({ shipment: s, po_number, supplier }) => (
                    <TableRow key={s.id} className="hover:bg-muted/30">
                      <TableCell className="tabular-nums text-xs font-medium">{s.tracking_number || "—"}</TableCell>
                      <TableCell className="text-sm">{po_number}</TableCell>
                      <TableCell className="text-sm">{supplier}</TableCell>
                      <TableCell className="text-sm text-muted-foreground">{s.shipping_method || "—"}</TableCell>
                      <TableCell className="text-sm">{s.warehouse_received_date || "—"}</TableCell>
                      <TableCell className="text-sm">{s.estimated_arrival || "—"}</TableCell>
                      <TableCell className="text-sm text-muted-foreground">{s.actual_arrival || "—"}</TableCell>
                      <TableCell><TrackingStatusBadge status={s.status} /></TableCell>
                      <TableCell className="text-right">
                        <div className="flex justify-end gap-0.5">
                          <Button variant="ghost" size="icon" onClick={() => openTrackEdit(s)} className="h-7 w-7 rounded-md"><Pencil className="h-3.5 w-3.5 text-muted-foreground" /></Button>
                          <Button variant="ghost" size="icon" onClick={() => trackDeleteMut.mutate(s.id)} className="h-7 w-7 rounded-md"><Trash2 className="h-3.5 w-3.5 text-muted-foreground" /></Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          </section>
        </TabsContent>
      </Tabs>

      <Dialog open={trackOpen} onOpenChange={setTrackOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader><DialogTitle>{trackEditing ? "Edit Tracking" : "Add Tracking"}</DialogTitle></DialogHeader>
          <div className="grid gap-3 pt-1">
            <div className="space-y-1.5">
              <Label className="text-xs font-medium">Purchase Order</Label>
              <Select
                value={trackForm.po_id || NO_PO}
                onValueChange={(v) => setTrackForm({ ...trackForm, po_id: v === NO_PO ? "" : v })}
              >
                <SelectTrigger className="h-9"><SelectValue placeholder="Not linked" /></SelectTrigger>
                <SelectContent>
                  <SelectItem value={NO_PO}>Not linked to a PO</SelectItem>
                  {orders.map((o: any) => (
                    <SelectItem key={o.id} value={o.id}>
                      {docNo(o.po_number)}{o.overseas_suppliers?.name ? ` · ${o.overseas_suppliers.name}` : ""}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label className="text-xs font-medium">Tracking Number *</Label>
                <Input value={trackForm.tracking_number} onChange={(e) => setTrackForm({ ...trackForm, tracking_number: e.target.value })} className="h-9" />
              </div>
              <div className="space-y-1.5">
                <Label className="text-xs font-medium">Method</Label>
                <Input value={trackForm.shipping_method} onChange={(e) => setTrackForm({ ...trackForm, shipping_method: e.target.value })} className="h-9" placeholder="e.g. Sea, Air" />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label className="text-xs font-medium">Received in China Warehouse</Label>
                <DateField value={trackForm.warehouse_received_date} onChange={(v) => setTrackForm({ ...trackForm, warehouse_received_date: v })} placeholder="Optional" />
              </div>
              <div className="space-y-1.5">
                <Label className="text-xs font-medium">Shipped Out</Label>
                <DateField value={trackForm.ship_date} onChange={(v) => setTrackForm({ ...trackForm, ship_date: v })} placeholder="Optional" />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label className="text-xs font-medium">Expected Arrival</Label>
                <DateField value={trackForm.estimated_arrival} onChange={(v) => setTrackForm({ ...trackForm, estimated_arrival: v })} placeholder="Optional" />
              </div>
              <div className="space-y-1.5">
                <Label className="text-xs font-medium">Arrived</Label>
                <DateField value={trackForm.actual_arrival} onChange={(v) => setTrackForm({ ...trackForm, actual_arrival: v })} placeholder="Optional" />
              </div>
            </div>
            <div className="space-y-1.5">
              <Label className="text-xs font-medium">Status</Label>
              <Select value={trackForm.status} onValueChange={(v) => setTrackForm({ ...trackForm, status: v as ShipmentTracking["status"] })}>
                <SelectTrigger className="h-9"><SelectValue /></SelectTrigger>
                <SelectContent>
                  {Object.entries(TRACKING_STATUS_LABELS).map(([value, label]) => (
                    <SelectItem key={value} value={value}>{label}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label className="text-xs font-medium">Notes</Label>
              <Textarea value={trackForm.notes} onChange={(e) => setTrackForm({ ...trackForm, notes: e.target.value })} className="resize-none" rows={2} />
            </div>
            <div className="flex justify-end gap-2 pt-1">
              <Button variant="outline" onClick={() => setTrackOpen(false)}>Cancel</Button>
              <Button onClick={handleTrackSubmit} disabled={trackCreateMut.isPending || trackUpdateMut.isPending}>
                {trackEditing ? "Save Changes" : "Add Tracking"}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
