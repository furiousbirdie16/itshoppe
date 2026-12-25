import { useState, useMemo } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { getInvoices, getCustomers, getInvoiceItems, getCashAccountOptions, markManualReceivablePaid, unmarkManualReceivablePaid, freshDocumentRow } from "@/lib/api";
import { supabase } from "@/integrations/supabase/client";
import { peso } from "@/lib/currency";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { StatusBadge } from "@/components/StatusBadge";
import { FinanceMobileCard } from "@/components/FinanceMobileCard";
import { Eye, Filter, AlertCircle, Clock, Receipt, Plus, Pencil, Trash2, CheckCircle2, Search } from "lucide-react";
import ExportButton from "@/components/ExportButton";
import { DocumentPreview } from "@/components/DocumentPreview";
import type { DocumentData } from "@/lib/pdf";
import { parseISO, isBefore, isToday } from "date-fns";
import { toast } from "sonner";
import { useAuth } from "@/contexts/AuthContext";
import { DateField } from "@/components/DateField";
import { useSort } from "@/hooks/use-sort";
import { SortableHeader } from "@/components/SortableHeader";
import { FilterCombobox } from "@/components/FilterCombobox";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useBranch } from "@/contexts/BranchContext";
import { BranchScope } from "@/components/BranchScope";
import { docNo } from "@/lib/doc-number";
import { searchMatches } from "@/lib/search";
import { DateRangeFilter } from "@/components/DateRangeFilter";
import { SuggestInput } from "@/components/SuggestInput";

interface ManualForm {
  /** Who owes it, typed. Not tied to the customer list. */
  person_name: string;
  description: string;
  amount: string;
  due_date: string;
  notes: string;
}

/** Who owes a manual receivable: the typed name, or the customer it was linked to before names were typed. */
const manualName = (m: { person_name?: string | null; customers?: { name?: string | null } | null }): string => m.person_name || m.customers?.name || "";

/** The "Where did the money go?" choice that marks it paid without touching any account. */
const OTHER_ACCOUNT = "other";

const emptyManualForm: ManualForm = { person_name: "", description: "", amount: "", due_date: "", notes: "" };

export default function PendingPaymentsPage() {
  const queryClient = useQueryClient();
  const { role } = useAuth();
  const isAdmin = role === "admin";
  const { activeBranchId } = useBranch();
  const [viewInv, setViewInv] = useState<string | null>(null);
  const [previewData, setPreviewData] = useState<DocumentData | null>(null);
  const [previewOpen, setPreviewOpen] = useState(false);

  // Manual receivable form state
  const [manualOpen, setManualOpen] = useState(false);
  const [editId, setEditId] = useState<string | null>(null);
  const [manualForm, setManualForm] = useState<ManualForm>(emptyManualForm);

  // Filters
  const [filterDateFrom, setFilterDateFrom] = useState("");
  const [filterDateTo, setFilterDateTo] = useState("");
  const [filterCustomer, setFilterCustomer] = useState("all");
  const [showFilters, setShowFilters] = useState(false);
  const [search, setSearch] = useState("");
  const [tab, setTab] = useState<"invoices" | "manual">("invoices");

  const { data: invoices = [] } = useQuery({ queryKey: ["invoices", activeBranchId], queryFn: () => getInvoices(activeBranchId) });
  const { data: customers = [] } = useQuery({ queryKey: ["customers"], queryFn: getCustomers });
  const { data: invItems = [] } = useQuery({ queryKey: ["invoice_items", viewInv], queryFn: () => getInvoiceItems(viewInv!), enabled: !!viewInv });

  const { data: manualReceivables = [] } = useQuery({
    queryKey: ["manual_receivables"],
    queryFn: async () => {
      const { data, error } = await (supabase as any)
        .from("manual_receivables")
        .select("*, customers(*)")
        .neq("status", "paid")
        .order("created_at", { ascending: false });
      if (error) throw error;
      return data || [];
    },
  });

  // Names only. Staff cannot read bank accounts or open the Bank page, but a
  // customer who settles by transfer has to be bankable all the same.
  const { data: accountOptions = [] } = useQuery({
    queryKey: ["cash-account-options"],
    queryFn: getCashAccountOptions,
  });
  const cashOptions = accountOptions.filter((a) => a.account_type === "petty_cash");
  const bankOptions = accountOptions.filter((a) => a.account_type === "bank");

  /** The receivable being collected, and the account picked for it. */
  const [payTarget, setPayTarget] = useState<any | null>(null);
  const [payAccountId, setPayAccountId] = useState<string>("");

  // Pending = invoices that are open and not yet paid (shipped/confirmed/unpaid).
  // Excludes reserved (not yet a sale), paid (already paid - pending shipment only),
  // completed, cancelled, and draft.
  const pendingInvoices = useMemo(() => {
    return invoices.filter((inv: any) => inv.status === "confirmed" || inv.status === "unpaid" || inv.status === "shipped");
  }, [invoices]);


  const isOverdue = (item: any): boolean => {
    if (!item.due_date) return true;
    const dueDate = parseISO(item.due_date);
    return isBefore(dueDate, new Date()) || isToday(dueDate);
  };

  // Apply date filters first (without customer) so we can derive available customers
  const dateFilteredInvoices = useMemo(() => pendingInvoices.filter((inv: any) => {
    if (filterDateFrom && inv.invoice_date < filterDateFrom) return false;
    if (filterDateTo && inv.invoice_date > filterDateTo) return false;
    return true;
  }), [pendingInvoices, filterDateFrom, filterDateTo]);

  // Names typed on earlier entries, offered while typing so the same person is spelt the same way.
  const manualNames = useMemo(() => manualReceivables.map(manualName).filter(Boolean), [manualReceivables]);

  const dateFilteredManual = useMemo(() => manualReceivables.filter((m: any) => {
    const dateStr = (m.created_at || "").split("T")[0];
    if (filterDateFrom && dateStr < filterDateFrom) return false;
    if (filterDateTo && dateStr > filterDateTo) return false;
    return true;
  }), [manualReceivables, filterDateFrom, filterDateTo]);

  // Customers that actually appear in the current (date-filtered) pending records
  const availableCustomers = useMemo(() => {
    const ids = new Set<string>();
    for (const inv of dateFilteredInvoices) if (inv.customer_id) ids.add(inv.customer_id);
    for (const m of dateFilteredManual) if (m.customer_id) ids.add(m.customer_id);
    return customers.filter((c: any) => ids.has(c.id));
  }, [dateFilteredInvoices, dateFilteredManual, customers]);

  const filteredInvoices = useMemo(() => {
    if (filterCustomer === "all") return dateFilteredInvoices;
    return dateFilteredInvoices.filter((inv: any) => inv.customer_id === filterCustomer);
  }, [dateFilteredInvoices, filterCustomer]);

  const filteredManual = useMemo(() => {
    if (filterCustomer === "all") return dateFilteredManual;
    const picked = customers.find((c) => c.id === filterCustomer);
    const pickedName = (picked?.name || "").trim().toLowerCase();
    return dateFilteredManual.filter((m: { customer_id?: string | null; person_name?: string | null }) =>
      m.customer_id === filterCustomer || (!!pickedName && manualName(m).trim().toLowerCase() === pickedName));
  }, [dateFilteredManual, filterCustomer]);

  const clearFilters = () => { setFilterDateFrom(""); setFilterDateTo(""); setFilterCustomer("all"); };

  const openPreview = async (listed: any) => {
    // Read the saved copy: the list may still hold the one from before an edit.
    const inv = await freshDocumentRow("invoices", listed);
    const lineItems = await getInvoiceItems(inv.id);
    setPreviewData({
      type: "invoice",
      number: docNo(inv.invoice_number),
      date: inv.invoice_date,
      status: inv.status,
      notes: inv.notes,
      recipientLabel: "Customer",
      recipientName: inv.customers?.name || "—",
      recipientContact: inv.customers?.contact_person,
      recipientEmail: inv.customers?.email,
      recipientPhone: inv.customers?.phone,
      recipientAddress: inv.customers?.address,
      extraFields: inv.due_date ? [{ label: "Due Date", value: inv.due_date }] : [],
      items: lineItems.map((li: any) => ({
        name: li.items?.name || li.item_name || "—",
        sku: li.items?.sku,
        quantity: li.quantity,
        unitPrice: Number(li.unit_price),
        total: li.quantity * Number(li.unit_price),
      })),
      totalAmount: Number(inv.total_amount),
    });
    setPreviewOpen(true);
  };

  // ===== Manual receivable mutations =====
  const saveManualMut = useMutation({
    mutationFn: async () => {
      const payload = {
        person_name: manualForm.person_name.trim() || null,
        // The typed name replaces the old customer link.
        customer_id: null,
        description: manualForm.description,
        amount: manualForm.amount ? parseFloat(manualForm.amount) : 0,
        due_date: manualForm.due_date || null,
        notes: manualForm.notes,
      };
      if (editId) {
        const { error } = await (supabase as any).from("manual_receivables").update(payload).eq("id", editId);
        if (error) throw error;
      } else {
        const { error } = await (supabase as any).from("manual_receivables").insert(payload);
        if (error) throw error;
      }
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["manual_receivables"] });
      toast.success(editId ? "Pending payment updated" : "Pending payment added");
      closeManual();
    },
    onError: (e: any) => toast.error(e.message || "Failed to save"),
  });

  const refreshMoney = () => {
    queryClient.invalidateQueries({ queryKey: ["manual_receivables"] });
    queryClient.invalidateQueries({ queryKey: ["cash-transactions"] });
    queryClient.invalidateQueries({ queryKey: ["cash-accounts"] });
    queryClient.invalidateQueries({ queryKey: ["finance-summary"] });
  };

  const openMarkPaid = (r: any) => {
    setPayTarget(r);
    // Cash is the usual answer, so start there rather than on nothing.
    setPayAccountId(cashOptions[0]?.id || bankOptions[0]?.id || "");
  };

  const undoPaidMut = useMutation({
    mutationFn: (id: string) => unmarkManualReceivablePaid(id),
    onSuccess: () => { refreshMoney(); toast.success("Put back to unpaid"); },
    onError: (e: any) => toast.error(e.message || "Could not undo it"),
  });

  const markPaidMut = useMutation({
    mutationFn: ({ id, accountId }: { id: string; accountId: string }) =>
      markManualReceivablePaid(id, accountId === OTHER_ACCOUNT ? null : accountId),
    onSuccess: (_res, vars) => {
      refreshMoney();
      setPayTarget(null);
      const account = accountOptions.find((a) => a.id === vars.accountId);
      // Paid rows leave the list, so an undo has to be offered here or the
      // wrong account cannot be corrected.
      toast.success(account ? `Collected into ${account.name}` : "Marked as paid. No account was changed.", {
        action: { label: "Undo", onClick: () => undoPaidMut.mutate(vars.id) },
      });
    },
    onError: (e: any) => toast.error(e.message || "Failed"),
  });

  const deleteManualMut = useMutation({
    mutationFn: async (id: string) => {
      const { error } = await (supabase as any).from("manual_receivables").delete().eq("id", id);
      if (error) throw error;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["manual_receivables"] });
      toast.success("Deleted");
    },
    onError: (e: any) => toast.error(e.message || "Failed"),
  });

  const openCreate = () => { setEditId(null); setManualForm(emptyManualForm); setManualOpen(true); };
  const openEdit = (m: any) => {
    setEditId(m.id);
    setManualForm({
      person_name: manualName(m),
      description: m.description || "",
      amount: m.amount != null ? String(m.amount) : "",
      due_date: m.due_date || "",
      notes: m.notes || "",
    });
    setManualOpen(true);
  };
  const closeManual = () => { setManualOpen(false); setEditId(null); setManualForm(emptyManualForm); };

  const handleSubmit = () => {
    if (!manualForm.description.trim()) { toast.error("Description is required"); return; }
    if (!manualForm.amount || parseFloat(manualForm.amount) <= 0) { toast.error("Amount must be greater than 0"); return; }
    saveManualMut.mutate();
  };

  // ===== Totals =====
  const invoiceTotal = filteredInvoices.reduce((s: number, inv: any) => s + Number(inv.total_amount), 0);
  const manualTotal = filteredManual.reduce((s: number, m: any) => s + Number(m.amount), 0);
  const totalPending = invoiceTotal + manualTotal;
  const overdueInvoices = filteredInvoices.filter(isOverdue).length;
  const overdueManual = filteredManual.filter(isOverdue).length;
  const overdueCount = overdueInvoices + overdueManual;
  const totalCount = filteredInvoices.length + filteredManual.length;


  // Invoices and manual entries live on separate tabs — clumped together they were
  // hard to read.
  const combinedRows = useMemo(() => {
    const rows = tab === "invoices"
      ? filteredInvoices.map((inv: any) => ({
        kind: "invoice" as const, raw: inv,
        source: "Invoice", reference: docNo(inv.invoice_number),
        customer: inv.customers?.name || "",
        date: inv.invoice_date || "",
        due_date: inv.due_date || "",
        status: inv.status || "",
        amount: Number(inv.total_amount),
      }))
      : filteredManual.map((m: any) => ({
        kind: "manual" as const, raw: m,
        source: "Manual", reference: m.description || "",
        customer: manualName(m),
        date: (m.created_at || "").split("T")[0],
        due_date: m.due_date || "",
        status: m.status || "",
        amount: Number(m.amount),
      }));

    const q = search.trim().toLowerCase();
    if (!q) return rows;

    return rows.filter((row) =>
      searchMatches(q, ...[row.source, row.reference, row.customer, row.date, row.due_date, row.status, String(row.amount)]),
    );
  }, [filteredInvoices, filteredManual, search, tab]);

  const { sort, toggle, sorted: sortedRows } = useSort<typeof combinedRows[number]>(combinedRows, {
    source: (r) => r.source,
    reference: (r) => r.reference,
    customer: (r) => r.customer,
    date: (r) => r.date,
    due_date: (r) => r.due_date,
    status: (r) => r.status,
    amount: (r) => r.amount,
  });

  return (
    <div className="space-y-6">
      <div className="page-toolbar">
        <div className="page-header mb-0">
          <h1 className="page-title">Receivables</h1>
          <p className="page-description"><BranchScope /> · {totalCount} pending · Total: {peso(totalPending)}</p>
        </div>
        <div className="toolbar-actions">
          <Button size="sm" onClick={openCreate} className="rounded-lg h-9 px-3 text-sm">
            <Plus className="h-4 w-4 mr-1.5" /> Add
          </Button>
          <Button variant="outline" size="sm" onClick={() => setShowFilters(!showFilters)} className="rounded-lg h-9 px-3 text-sm">
            <Filter className="h-4 w-4 mr-1.5" /> Filters
          </Button>
          <ExportButton
            data={[
              ...filteredInvoices.map((r: any) => ({ source: "Invoice", number: docNo(r.invoice_number), customer: r.customers?.name || "", description: "", status: r.status, date: r.invoice_date, due_date: r.due_date || "Due now", amount: r.total_amount })),
              ...filteredManual.map((r: any) => ({ source: "Manual", number: "—", customer: manualName(r), description: r.description, status: r.status, date: (r.created_at || "").split("T")[0], due_date: r.due_date || "Due now", amount: r.amount })),
            ]}
            columns={{
              "Source": (r: any) => r.source,
              "Invoice #": (r: any) => r.number,
              "Customer": (r: any) => r.customer,
              "Description": (r: any) => r.description,
              "Status": (r: any) => r.status,
              "Date": (r: any) => r.date,
              "Due Date": (r: any) => r.due_date,
              "Amount": (r: any) => r.amount,
            }}
            dateField={(r: any) => r.date || ""}
            fileName="Pending_Payments"
          />
        </div>
      </div>

      <div className="relative max-w-sm">
        <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
        <Input
          placeholder="Search pending payments..."
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className="pl-9"
        />
      </div>

      {/* Summary cards */}
      <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 sm:gap-4">
        <div className="rounded-lg border bg-card p-3 sm:p-4 min-w-0">
          <div className="flex items-center gap-2 text-xs sm:text-sm text-muted-foreground mb-1"><Clock className="h-4 w-4 shrink-0" /> <span className="truncate">Total Pending</span></div>
          <p className="text-lg sm:text-2xl font-bold truncate">{peso(totalPending)}</p>
          <p className="text-xs text-muted-foreground">{totalCount} pending</p>
        </div>
        <div className="rounded-lg border bg-destructive/5 border-destructive/20 p-3 sm:p-4 min-w-0">
          <div className="flex items-center gap-2 text-xs sm:text-sm text-destructive mb-1"><AlertCircle className="h-4 w-4 shrink-0" /> Overdue</div>
          <p className="text-lg sm:text-2xl font-bold text-destructive">{overdueCount}</p>
          <p className="text-xs text-muted-foreground">past due</p>
        </div>
        <div className="rounded-lg border bg-card p-3 sm:p-4 min-w-0 col-span-2 sm:col-span-1">
          <div className="flex items-center gap-2 text-xs sm:text-sm text-muted-foreground mb-1"><Receipt className="h-4 w-4 shrink-0" /> On Time</div>
          <p className="text-lg sm:text-2xl font-bold">{totalCount - overdueCount}</p>
          <p className="text-xs text-muted-foreground">not yet due</p>
        </div>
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
              emptyText="No customers with pending payments"
            />
          </div>
          <Button variant="ghost" size="sm" onClick={clearFilters} className="h-8 text-xs">Clear</Button>
        </div>
      )}

      {/* Invoice details dialog */}
      <Dialog open={!!viewInv} onOpenChange={() => setViewInv(null)}>
        <DialogContent className="max-w-lg">
          <DialogHeader><DialogTitle className="text-lg">Invoice Details</DialogTitle></DialogHeader>
          <div className="data-table-wrapper mt-2">
            <Table>
              <TableHeader><TableRow><TableHead className="text-xs">Item</TableHead><TableHead className="text-xs">Qty</TableHead><TableHead className="text-xs text-right">Price</TableHead><TableHead className="text-xs text-right">Total</TableHead></TableRow></TableHeader>
              <TableBody>
                {invItems.map((li: any) => (
                  <TableRow key={li.id}>
                    <TableCell className="text-sm font-medium">{li.items?.name || li.item_name || "—"}</TableCell>
                    <TableCell className="text-sm">{li.quantity}</TableCell>
                    <TableCell className="text-sm text-right">{peso(Number(li.unit_price))}</TableCell>
                    <TableCell className="text-sm text-right font-medium">{peso(li.quantity * Number(li.unit_price))}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </DialogContent>
      </Dialog>

      {/* Manual receivable form dialog */}
      <Dialog open={manualOpen} onOpenChange={(o) => !o && closeManual()}>
        <DialogContent className="max-w-md">
          <DialogHeader><DialogTitle className="text-lg">{editId ? "Edit Pending Payment" : "Add Pending Payment"}</DialogTitle></DialogHeader>
          <div className="space-y-3 py-2">
            <div className="space-y-1.5">
              <Label className="text-xs font-medium">Name</Label>
              <SuggestInput
                value={manualForm.person_name}
                onChange={(person_name) => setManualForm({ ...manualForm, person_name })}
                options={manualNames}
                placeholder="Who owes this payment?"
                className="h-9"
              />
            </div>
            <div className="space-y-1.5">
              <Label className="text-xs font-medium">Description *</Label>
              <Input value={manualForm.description} onChange={e => setManualForm({ ...manualForm, description: e.target.value })} placeholder="What is this payment for?" className="h-9" />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label className="text-xs font-medium">Amount *</Label>
                <Input type="number" step="0.01" min="0" value={manualForm.amount} onChange={e => setManualForm({ ...manualForm, amount: e.target.value })} className="h-9" />
              </div>
              <div className="space-y-1.5">
                <Label className="text-xs font-medium">Due Date</Label>
                <DateField value={manualForm.due_date} onChange={v => setManualForm({ ...manualForm, due_date: v })} />
              </div>
            </div>
            <div className="space-y-1.5">
              <Label className="text-xs font-medium">Notes</Label>
              <Textarea value={manualForm.notes} onChange={e => setManualForm({ ...manualForm, notes: e.target.value })} rows={2} className="text-sm" />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={closeManual}>Cancel</Button>
            <Button onClick={handleSubmit} disabled={saveManualMut.isPending}>{editId ? "Save Changes" : "Add"}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Tabs value={tab} onValueChange={(v) => setTab(v as typeof tab)}>
        <TabsList>
          <TabsTrigger value="invoices">
            Invoices
            <span className="ml-1.5 text-xs text-muted-foreground">{filteredInvoices.length}</span>
          </TabsTrigger>
          <TabsTrigger value="manual">
            Manual
            <span className="ml-1.5 text-xs text-muted-foreground">{filteredManual.length}</span>
          </TabsTrigger>
        </TabsList>
      </Tabs>

      <p className="text-sm text-muted-foreground -mt-3">
        {tab === "invoices"
          ? `${filteredInvoices.length} invoice${filteredInvoices.length === 1 ? "" : "s"} · ${peso(invoiceTotal)}`
          : `${filteredManual.length} manual entr${filteredManual.length === 1 ? "y" : "ies"} · ${peso(manualTotal)}`}
      </p>

      {/* Phones get stacked cards; on a seven-column table the amount and the
          overdue flag — the two reasons to open this page — scroll out of view. */}
      <div className="md:hidden space-y-2">
        {sortedRows.length === 0 ? (
          <div className="rounded-lg border bg-card">
            <div className="empty-state">
              <Receipt className="empty-state-icon" />
              <p className="text-sm">{tab === "invoices" ? "No pending invoices" : "No manual receivables"}</p>
            </div>
          </div>
        ) : (
          sortedRows.map((row) => {
            const isInvoice = row.kind === "invoice";
            const r = row.raw as any;
            const overdue = isOverdue(r);
            const dueDate = r.due_date;
            return (
              <FinanceMobileCard
                key={`${isInvoice ? "inv" : "man"}-${r.id}`}
                className={overdue ? "border-destructive/40 bg-destructive/5" : undefined}
                title={
                  isInvoice
                    ? <span className="tabular-nums text-xs font-semibold">{docNo(r.invoice_number)}</span>
                    : r.description || "—"
                }
                subtitle={(isInvoice ? r.customers?.name : manualName(r)) || "—"}
                amount={peso(Number(isInvoice ? r.total_amount : r.amount))}
                badge={<StatusBadge status={r.status} context="invoice" />}
                meta={
                  <>
                    <span>{isInvoice ? r.invoice_date : (r.created_at || "").split("T")[0]}</span>
                    <span className={overdue || !dueDate ? "text-destructive font-medium" : ""}>
                      {(overdue || !dueDate) && <AlertCircle className="h-3 w-3 inline mr-0.5" />}
                      {dueDate ? `Due ${dueDate}` : "Due now"}
                    </span>
                  </>
                }
                actions={
                  isInvoice ? (
                    <Button variant="ghost" size="icon" onClick={() => openPreview(r)} className="h-8 w-8 rounded-md" aria-label="Preview">
                      <Eye className="h-3.5 w-3.5 text-muted-foreground" />
                    </Button>
                  ) : (
                    <>
                      <Button variant="ghost" size="icon" onClick={() => openMarkPaid(r)} className="h-8 w-8 rounded-md" aria-label="Mark as Paid">
                        <CheckCircle2 className="h-3.5 w-3.5 text-muted-foreground" />
                      </Button>
                      <Button variant="ghost" size="icon" onClick={() => openEdit(r)} className="h-8 w-8 rounded-md" aria-label="Edit">
                        <Pencil className="h-3.5 w-3.5 text-muted-foreground" />
                      </Button>
                      {isAdmin && (
                        <Button
                          variant="ghost"
                          size="icon"
                          onClick={() => { if (confirm("Delete this pending payment?")) deleteManualMut.mutate(r.id); }}
                          className="h-8 w-8 rounded-md"
                          aria-label="Delete"
                        >
                          <Trash2 className="h-3.5 w-3.5 text-destructive" />
                        </Button>
                      )}
                    </>
                  )
                }
              />
            );
          })
        )}
      </div>

      <div className="data-table-wrapper hidden md:block">
        <Table>
          <TableHeader>
            <TableRow>
              <SortableHeader sortKey="reference" label={tab === "invoices" ? "Invoice #" : "Description"} sort={sort} onToggle={toggle} />
              <SortableHeader sortKey="customer" label="Customer" sort={sort} onToggle={toggle} />
              <SortableHeader sortKey="date" label="Date" sort={sort} onToggle={toggle} />
              <SortableHeader sortKey="due_date" label="Due Date" sort={sort} onToggle={toggle} />
              <SortableHeader sortKey="status" label="Status" sort={sort} onToggle={toggle} />
              <SortableHeader sortKey="amount" label="Amount" sort={sort} onToggle={toggle} align="right" />
              <TableHead className="text-xs text-right w-32">Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {sortedRows.length === 0 ? (
              <TableRow><TableCell colSpan={7}><div className="empty-state"><Receipt className="empty-state-icon" /><p className="text-sm">{tab === "invoices" ? "No pending invoices" : "No manual receivables"}</p></div></TableCell></TableRow>
            ) : sortedRows.map((row) => {
              if (row.kind === "invoice") {
                const inv = row.raw;
                const overdue = isOverdue(inv);
                return (
                  <TableRow key={`inv-${inv.id}`} className={overdue ? "bg-destructive/5 hover:bg-destructive/10" : "hover:bg-muted/30"}>
                    <TableCell className="tabular-nums text-xs font-semibold">{docNo(inv.invoice_number)}</TableCell>
                    <TableCell className="text-sm">{inv.customers?.name || "—"}</TableCell>
                    <TableCell className="text-sm text-muted-foreground">{inv.invoice_date}</TableCell>
                    <TableCell className="text-sm">
                      {inv.due_date ? (
                        <span className={overdue ? "text-destructive font-medium" : ""}>
                          {overdue && <AlertCircle className="h-3 w-3 inline mr-1" />}
                          {inv.due_date}
                        </span>
                      ) : (
                        <span className="text-destructive font-medium"><AlertCircle className="h-3 w-3 inline mr-1" />Due now</span>
                      )}
                    </TableCell>
                    <TableCell><StatusBadge status={inv.status} context="invoice" /></TableCell>
                    <TableCell className="text-right text-sm font-medium">{peso(Number(inv.total_amount))}</TableCell>
                    <TableCell className="text-right">
                      <div className="flex justify-end gap-0.5">
                        <Button variant="ghost" size="icon" onClick={() => openPreview(inv)} title="Preview" className="h-7 w-7 rounded-md"><Eye className="h-3.5 w-3.5 text-muted-foreground" /></Button>
                      </div>
                    </TableCell>
                  </TableRow>
                );
              }
              const m = row.raw;
              const overdue = isOverdue(m);
              return (
                <TableRow key={`man-${m.id}`} className={overdue ? "bg-destructive/5 hover:bg-destructive/10" : "hover:bg-muted/30"}>
                  <TableCell className="text-sm">{m.description || "—"}</TableCell>
                  <TableCell className="text-sm">{manualName(m) || "—"}</TableCell>
                  <TableCell className="text-sm text-muted-foreground">{(m.created_at || "").split("T")[0]}</TableCell>
                  <TableCell className="text-sm">
                    {m.due_date ? (
                      <span className={overdue ? "text-destructive font-medium" : ""}>
                        {overdue && <AlertCircle className="h-3 w-3 inline mr-1" />}
                        {m.due_date}
                      </span>
                    ) : (
                      <span className="text-destructive font-medium"><AlertCircle className="h-3 w-3 inline mr-1" />Due now</span>
                    )}
                  </TableCell>
                  <TableCell><StatusBadge status={m.status} context="invoice" /></TableCell>
                  <TableCell className="text-right text-sm font-medium">{peso(Number(m.amount))}</TableCell>
                  <TableCell className="text-right">
                    <div className="flex justify-end gap-0.5">
                      <Button variant="ghost" size="icon" onClick={() => openMarkPaid(m)} title="Mark as Paid" className="h-7 w-7 rounded-md"><CheckCircle2 className="h-3.5 w-3.5 text-muted-foreground" /></Button>
                      <Button variant="ghost" size="icon" onClick={() => openEdit(m)} title="Edit" className="h-7 w-7 rounded-md"><Pencil className="h-3.5 w-3.5 text-muted-foreground" /></Button>
                      {isAdmin && (
                        <Button variant="ghost" size="icon" onClick={() => { if (confirm("Delete this pending payment?")) deleteManualMut.mutate(m.id); }} title="Delete" className="h-7 w-7 rounded-md"><Trash2 className="h-3.5 w-3.5 text-destructive" /></Button>
                      )}
                    </div>
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </div>

      {/* Collecting a pending payment. The account list is names only, so a
          staff member can bank it without the Bank page or any balance. */}
      <Dialog open={!!payTarget} onOpenChange={(o) => { if (!o) setPayTarget(null); }}>
        <DialogContent className="max-w-md">
          <DialogHeader><DialogTitle className="text-lg">Mark as Paid</DialogTitle></DialogHeader>
          {payTarget && (
            <div className="space-y-4">
              <div className="rounded-lg border bg-muted/30 px-3 py-2 text-sm">
                <p className="font-medium">{manualName(payTarget) || payTarget.description || "Pending payment"}</p>
                <p className="text-xs text-muted-foreground">
                  {payTarget.description && manualName(payTarget) ? `${payTarget.description} · ` : ""}
                  {peso(Number(payTarget.amount || 0))}
                </p>
              </div>
              <div className="space-y-1.5">
                <Label className="text-xs font-medium">Where did the money go?</Label>
                <Select value={payAccountId} onValueChange={setPayAccountId}>
                  <SelectTrigger className="h-9"><SelectValue placeholder="Select an account" /></SelectTrigger>
                  <SelectContent>
                    {cashOptions.map((a) => (
                      <SelectItem key={a.id} value={a.id}>{a.name}</SelectItem>
                    ))}
                    {bankOptions.map((a) => (
                      <SelectItem key={a.id} value={a.id}>{a.name}</SelectItem>
                    ))}
                    <SelectItem value={OTHER_ACCOUNT}>Other (no account)</SelectItem>
                  </SelectContent>
                </Select>
                <p className="text-[11px] text-muted-foreground">
                  {payAccountId === OTHER_ACCOUNT
                    ? "Marked as paid only. No bank or cash balance changes."
                    : `${peso(Number(payTarget.amount || 0))} is recorded as money in on this account.`}
                </p>
              </div>
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setPayTarget(null)}>Cancel</Button>
            <Button
              onClick={() => payTarget && markPaidMut.mutate({ id: payTarget.id, accountId: payAccountId })}
              disabled={!payAccountId || markPaidMut.isPending}
            >
              {markPaidMut.isPending ? "Saving..." : "Mark Paid"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <DocumentPreview open={previewOpen} onClose={() => setPreviewOpen(false)} data={previewData} />
    </div>
  );
}
