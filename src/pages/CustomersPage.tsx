import { memo, useEffect, useMemo, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { getCustomers, createCustomer, updateCustomer, deleteCustomer, getCustomerSalesActivity, SOLD_INVOICE_STATUSES, getCustomerOrders, mergeCustomers, getItems } from "@/lib/api";
import { ItemSearch } from "@/components/ItemSearch";
import { supabase } from "@/integrations/supabase/client";
import { fetchAllRows } from "@/lib/paginate";
import { peso } from "@/lib/currency";
import { format, differenceInCalendarDays, startOfDay, endOfDay, subDays } from "date-fns";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import { Badge } from "@/components/ui/badge";
import { Calendar } from "@/components/ui/calendar";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { Sheet, SheetContent, SheetFooter, SheetHeader, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { Plus, Pencil, Trash2, Users, Search, CalendarIcon, X, MapPin, Download, BellRing, History, SlidersHorizontal, MoreHorizontal, Receipt, Merge, Tag } from "lucide-react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import { toast } from "sonner";
import type { Customer } from "@/types/database";
import { BulkEditDialog, type BulkField } from "@/components/BulkEditDialog";
import { useSort } from "@/hooks/use-sort";
import { SortableHeader } from "@/components/SortableHeader";
import { FilterCombobox } from "@/components/FilterCombobox";
import { emptyAddress, type AddressValue } from "@/components/AddressSelector";
import { formatLocationChip } from "@/lib/locations";
import { CustomerWarrantyList } from "@/components/CustomerWarrantyList";
import { CustomerPricesList } from "@/components/CustomerPricesList";
import { CustomerFormFields, buildCustomerPayload, customerToForm, emptyCustomerForm, type CustomerFormValue } from "@/components/CustomerFormFields";
import { Link } from "react-router-dom";
import { CLASSIFICATIONS, classificationMeta, getFollowUpInfo, markFollowedUp, getFollowUpHistory, type ClassificationValue } from "@/lib/followUps";
import { ColumnVisibilityMenu, useColumnVisibility, type ColumnDef } from "@/components/ColumnVisibility";
import { TagsFilter, normalizeTag, tagKey } from "@/components/TagsInput";
import { Tag as TagIcon } from "lucide-react";
import { docNo } from "@/lib/doc-number";
import { searchMatches } from "@/lib/search";

const CUSTOMER_COLUMNS: ColumnDef[] = [
  { key: "name", label: "Customer Name", required: true },
  { key: "type", label: "Type", defaultVisible: true },
  { key: "tags", label: "Tags", defaultVisible: true },
  { key: "location", label: "Location", defaultVisible: true },
  { key: "agent", label: "Sales Agent", defaultVisible: true },
  { key: "lastOrder", label: "Last Paid", defaultVisible: true },
  { key: "activity", label: "Activity", defaultVisible: true },
  { key: "followUp", label: "Last Follow-up", defaultVisible: true },
  { key: "orders", label: "# Orders", defaultVisible: false },
  { key: "total", label: "Total ₱", defaultVisible: true },
  { key: "contact", label: "Contact Person", defaultVisible: false },
  { key: "email", label: "Email", defaultVisible: false },
  { key: "phone", label: "Phone", defaultVisible: false },
];

type ActivityBucket = "7" | "14" | "21" | "30" | "dormant" | "never";

const ACTIVITY_PRESETS: { v: "all" | ActivityBucket; l: string }[] = [
  { v: "all", l: "All" },
  { v: "7", l: "≤7d" },
  { v: "14", l: "≤14d" },
  { v: "21", l: "≤21d" },
  { v: "30", l: "≤30d" },
  { v: "dormant", l: "Dormant" },
];

/**
 * How recently a customer ordered.
 *
 * The label says what it means — "Active", "Dormant" — rather than "< 7", which
 * read as a threshold nobody could place without the filter row next to it. How
 * recent within that is carried by the dot colour and the Last Order column,
 * which already prints the exact number of days.
 */
function activityFromDays(days: number | null): { bucket: ActivityBucket; label: string; variant: "default" | "secondary" | "destructive" | "outline"; className: string; dotClass: string } {
  if (days === null) return { bucket: "never", label: "Not yet paid", variant: "outline", className: "text-muted-foreground", dotClass: "bg-muted-foreground/40" };
  if (days <= 7) return { bucket: "7", label: "Active", variant: "default", className: "bg-success/15 text-success border-success/30", dotClass: "bg-success" };
  if (days <= 14) return { bucket: "14", label: "Active", variant: "secondary", className: "bg-success/15 text-success border-success/30", dotClass: "bg-success" };
  if (days <= 21) return { bucket: "21", label: "Active", variant: "secondary", className: "bg-warning/15 text-warning border-warning/30", dotClass: "bg-warning" };
  if (days <= 30) return { bucket: "30", label: "Active", variant: "secondary", className: "bg-warning/15 text-warning border-warning/30", dotClass: "bg-warning" };
  return { bucket: "dormant", label: "Dormant", variant: "destructive", className: "bg-destructive/15 text-destructive border-destructive/30", dotClass: "bg-destructive" };
}

/** A customer counts as active while their last payment is inside this window. */
const ACTIVE_WINDOW_DAYS = 30;
type CustomerTab = "all" | "active" | "inactive";

function csvCell(v: unknown): string {
  const s = v === null || v === undefined ? "" : String(v);
  if (/[",\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

const addressOf = (c: Customer): AddressValue => ({
  country: c.country || "Philippines",
  province_state: c.province_state || "",
  city_municipality: c.city_municipality || "",
  district_area: c.district_area || "",
  barangay_village: c.barangay_village || "",
  full_address: c.full_address || c.address || "",
  postal_code: c.postal_code || "",
});

/**
 * The add / edit customer form, holding what is typed in its own state.
 *
 * It used to live in the page, so every key pressed redrew the whole customer
 * table behind the dialog, and typing lagged. Now a key redraws the form only.
 */
const CustomerFormDialog = memo(function CustomerFormDialog({
  open, onOpenChange, editing, customers, onSave, saving,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  editing: Customer | null;
  customers: Customer[];
  onSave: (payload: Partial<Customer>) => void;
  saving: boolean;
}) {
  const [form, setForm] = useState<CustomerFormValue>(emptyCustomerForm());
  const [address, setAddress] = useState<AddressValue>(emptyAddress());

  useEffect(() => {
    if (!open) return;
    setForm(editing ? customerToForm(editing) : emptyCustomerForm());
    setAddress(editing ? addressOf(editing) : emptyAddress());
  }, [open, editing]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-2xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="text-lg">{editing ? "Edit Customer" : "New Customer"}</DialogTitle>
        </DialogHeader>
        <div className="grid gap-4 pt-2">
          <CustomerFormFields
            form={form}
            setForm={setForm}
            address={address}
            setAddress={setAddress}
            customers={customers}
            editingId={editing?.id}
          />

          <Button
            onClick={() => onSave(buildCustomerPayload(form, address, editing?.reseller_id))}
            disabled={saving}
            className="mt-2 rounded-lg h-9"
          >
            {editing ? "Update" : "Create Customer"}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
});

export default function CustomersPage() {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<Customer | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [search, setSearch] = useState("");
  const [activityFilter, setActivityFilter] = useState<"all" | ActivityBucket>("all");
  const [tab, setTab] = useState<CustomerTab>("all");
  const [agentFilter, setAgentFilter] = useState<string>("all");
  const [classFilter, setClassFilter] = useState<"all" | ClassificationValue>("all");
  /** "all", "direct", "via" (any reseller), or one reseller's id. */
  const [sourceFilter, setSourceFilter] = useState<string>("all");
  const [followUpFilter, setFollowUpFilter] = useState<"all" | "active" | "needs" | "never">("all");
  const [countryFilter, setCountryFilter] = useState<string>("all");
  const [provinceFilter, setProvinceFilter] = useState<string>("all");
  const [cityFilter, setCityFilter] = useState<string>("all");
  const [dateFrom, setDateFrom] = useState<Date | undefined>();
  const [dateTo, setDateTo] = useState<Date | undefined>();
  const [tagFilter, setTagFilter] = useState<string[]>([]);
  /** An item id: only customers who have bought it. "" for any. */
  const [boughtItemId, setBoughtItemId] = useState("");
  const [filtersOpen, setFiltersOpen] = useState(false);

  // Follow-up dialog state
  const [followDialog, setFollowDialog] = useState<{ customer: Customer; notes: string } | null>(null);
  const [historyDialog, setHistoryDialog] = useState<Customer | null>(null);

  const { visible: colVisible, isVisible: showCol, toggle: toggleCol, reset: resetCols } = useColumnVisibility("customers.columns.v1", CUSTOMER_COLUMNS);

  const fromStr = dateFrom ? format(startOfDay(dateFrom), "yyyy-MM-dd") : null;
  const toStr = dateTo ? format(endOfDay(dateTo), "yyyy-MM-dd") : null;

  const { data: customers = [], isLoading } = useQuery({ queryKey: ["customers"], queryFn: getCustomers });

  const { data: activityMap = {} } = useQuery({
    queryKey: ["customer_sales_activity", customers.map((c) => c.id).sort().join(",")],
    queryFn: () => getCustomerSalesActivity(customers.map((c) => c.id)),
    enabled: customers.length > 0,
  });

  const { data: customerStats = {} } = useQuery({
    queryKey: ["customer_invoice_stats", fromStr, toStr],
    queryFn: async () => {
      // Paged: a short read here would undercount a customer's orders and
      // spend, which reads as a quiet customer rather than a missing page.
      const data = await fetchAllRows<any>(() => {
        let q = supabase
          .from("invoices")
          .select("id, customer_id, total_amount, invoice_date")
          // What the customer has actually bought, on the same basis as the
          // dashboard's sales figures. "completed" was missing, so a customer
          // whose orders had all been fulfilled showed no spend at all.
          .in("status", SOLD_INVOICE_STATUSES)
          .order("id");
        if (fromStr) q = q.gte("invoice_date", fromStr);
        if (toStr) q = q.lte("invoice_date", toStr);
        return q;
      });
      const map: Record<string, { orders: number; total: number }> = {};
      for (const inv of data) {
        if (!inv.customer_id) continue;
        const e = map[inv.customer_id] || { orders: 0, total: 0 };
        e.orders += 1;
        e.total += Number(inv.total_amount || 0);
        map[inv.customer_id] = e;
      }
      return map;
    },
  });

  const { data: items = [] } = useQuery({ queryKey: ["items"], queryFn: getItems });
  const boughtItem = useMemo(() => items.find((i) => i.id === boughtItemId) || null, [items, boughtItemId]);

  /**
   * Who has bought the chosen item, from invoice lines. An unpaid invoice still
   * counts — the customer bought it — but cancelled and draft ones do not. The
   * "Last order between" dates narrow it too, so "bought it in the last 90 days"
   * is one filter away. Lines typed in by name with no item linked are matched
   * on the name, or a customer who bought it that way would be missing.
   */
  const { data: boughtByCustomer, isFetching: boughtLoading } = useQuery({
    queryKey: ["customers_bought_item", boughtItemId, boughtItem?.name ?? "", fromStr, toStr],
    enabled: !!boughtItemId,
    queryFn: async () => {
      const lines = (build: (q: any) => any) =>
        fetchAllRows<any>(() => {
          let q = supabase
            .from("invoice_items")
            .select("id, quantity, invoices!inner(customer_id, status, invoice_date)")
            .not("invoices.status", "in", "(cancelled,draft)");
          if (fromStr) q = q.gte("invoices.invoice_date", fromStr);
          if (toStr) q = q.lte("invoices.invoice_date", toStr);
          return build(q).order("id");
        });
      const [byId, byName] = await Promise.all([
        lines((q) => q.eq("item_id", boughtItemId)),
        boughtItem?.name
          ? lines((q) => q.is("item_id", null).ilike("item_name", boughtItem.name.replace(/[%_\\]/g, (ch: string) => "\\" + ch)))
          : Promise.resolve([]),
      ]);
      const map = new Map<string, number>();
      for (const l of [...byId, ...byName]) {
        const cid = l.invoices?.customer_id;
        if (!cid) continue;
        map.set(cid, (map.get(cid) || 0) + Number(l.quantity || 0));
      }
      return map;
    },
  });

  const today = new Date();
  type CustomerRow = Customer & { _orders: number; _total: number; _lastAgent: string; _lastDate: string | null; _daysSince: number | null };
  const enriched: CustomerRow[] = useMemo(
    () =>
      customers.map((c) => {
        const a = activityMap[c.id];
        const lastDate = a?.lastDate || null;
        const days = lastDate ? differenceInCalendarDays(today, new Date(lastDate)) : null;
        return {
          ...c,
          _orders: customerStats[c.id]?.orders || 0,
          _total: customerStats[c.id]?.total || 0,
          _lastAgent: a?.lastAgent || "",
          _lastDate: lastDate,
          _daysSince: days,
        };
      }),
    [customers, customerStats, activityMap],
  );

  const agentOptions = useMemo(() => {
    const set = new Set<string>();
    for (const c of enriched) if (c._lastAgent) set.add(c._lastAgent);
    return Array.from(set).sort().map((name) => ({ value: name, label: name }));
  }, [enriched]);

  const countryOptions = useMemo(() => {
    const set = new Set<string>();
    for (const c of enriched) if (c.country) set.add(c.country);
    return Array.from(set).sort().map((v) => ({ value: v, label: v }));
  }, [enriched]);

  /**
   * A country tells you nothing when every customer is in the same one — it
   * filled the Location column with "Philippines" on every row. Below one
   * distinct country, only city and province are shown.
   */
  const locationChipFor = (c: { country?: string | null; province_state?: string | null; city_municipality?: string | null }) => {
    const chip = formatLocationChip(c);
    if (countryOptions.length <= 1 && chip === (c.country || "")) return "";
    return chip;
  };

  const provinceOptions = useMemo(() => {
    const set = new Set<string>();
    for (const c of enriched) {
      if (countryFilter !== "all" && c.country !== countryFilter) continue;
      if (c.province_state) set.add(c.province_state);
    }
    return Array.from(set).sort().map((v) => ({ value: v, label: v }));
  }, [enriched, countryFilter]);

  const cityOptions = useMemo(() => {
    const set = new Set<string>();
    for (const c of enriched) {
      if (countryFilter !== "all" && c.country !== countryFilter) continue;
      if (provinceFilter !== "all" && c.province_state !== provinceFilter) continue;
      if (c.city_municipality) set.add(c.city_municipality);
    }
    return Array.from(set).sort().map((v) => ({ value: v, label: v }));
  }, [enriched, countryFilter, provinceFilter]);

  // Channels people have already been recorded under, offered back so the
  // vocabulary settles without needing a fixed list in the schema.
  /** Customers marked Reseller, for the pickers and the "via" labels. */
  const resellers = useMemo(
    () => (customers as Customer[])
      .filter((c) => c.classification === "reseller")
      .map((c) => ({ id: c.id, name: c.name }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    [customers],
  );
  const customerNameById = useMemo(
    () => new Map((customers as Customer[]).map((c) => [c.id, c.name])),
    [customers],
  );

  const tagOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const c of customers) {
      const tags = Array.isArray(c.tags) ? c.tags : [];
      for (const t of tags) {
        const clean = normalizeTag(t);
        if (!clean) continue;
        const k = tagKey(clean);
        if (!map.has(k)) map.set(k, clean);
      }
    }
    return Array.from(map.values()).sort((a, b) => a.localeCompare(b));
  }, [customers]);

  const tabCounts = useMemo(() => {
    let active = 0;
    for (const c of enriched) {
      if (c._daysSince !== null && c._daysSince <= ACTIVE_WINDOW_DAYS) active++;
    }
    return { all: enriched.length, active, inactive: enriched.length - active };
  }, [enriched]);

  const filtered = enriched.filter((customer) => {
    const q = search.trim().toLowerCase();
    if (q) {
      const cls = classificationMeta(customer.classification).label;
      const hit = searchMatches(q, ...[customer.name, customer.contact_person, customer.email, customer.phone, customer.address, customer._lastAgent, customer.country, customer.province_state, customer.city_municipality, customer.barangay_village, customer.full_address, cls]);
      if (!hit) return false;
    }
    if (tab !== "all") {
      // Never paid counts as inactive: an order still awaiting payment is not
      // evidence the customer is currently buying.
      const isActive = customer._daysSince !== null && customer._daysSince <= ACTIVE_WINDOW_DAYS;
      if (tab === "active" && !isActive) return false;
      if (tab === "inactive" && isActive) return false;
    }
    if (activityFilter !== "all") {
      const b = activityFromDays(customer._daysSince).bucket;
      if (b !== activityFilter) return false;
    }
    if (agentFilter !== "all" && customer._lastAgent !== agentFilter) return false;
    if (classFilter !== "all" && (customer.classification || "retail") !== classFilter) return false;
    if (sourceFilter === "direct" && customer.reseller_id) return false;
    if (sourceFilter === "via" && !customer.reseller_id) return false;
    if (sourceFilter !== "all" && sourceFilter !== "direct" && sourceFilter !== "via" && customer.reseller_id !== sourceFilter) return false;
    if (followUpFilter !== "all") {
      const s = getFollowUpInfo(customer.last_follow_up_at).status;
      if (followUpFilter === "active" && s !== "active") return false;
      if (followUpFilter === "needs" && s !== "needs") return false;
      if (followUpFilter === "never" && s !== "never") return false;
    }
    if (countryFilter !== "all" && customer.country !== countryFilter) return false;
    if (provinceFilter !== "all" && customer.province_state !== provinceFilter) return false;
    if (cityFilter !== "all" && customer.city_municipality !== cityFilter) return false;
    if (boughtItemId) {
      // Until the lookup answers, show nobody rather than everybody: a full
      // list under "bought Dry Ice" reads as an answer.
      if (!boughtByCustomer || !boughtByCustomer.has(customer.id)) return false;
    }
    if (tagFilter.length > 0) {
      const custTagKeys = new Set((customer.tags || []).map((t) => tagKey(t)));
      const hasAll = tagFilter.every((t) => custTagKeys.has(tagKey(t)));
      if (!hasAll) return false;
    }
    return true;
  });

  const toggleAll = () => {
    if (filtered.length > 0 && filtered.every((c) => selectedIds.has(c.id))) setSelectedIds(new Set());
    else setSelectedIds(new Set(filtered.map((c) => c.id)));
  };
  const toggleOne = (id: string) => {
    const next = new Set(selectedIds);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setSelectedIds(next);
  };

  const bulkDeleteMut = useMutation({
    mutationFn: async () => { for (const id of selectedIds) await deleteCustomer(id); },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["customers"] });
      setSelectedIds(new Set());
      toast.success(`Deleted ${selectedIds.size} customers`);
    },
  });

  // --- Merging duplicates -------------------------------------------------
  // The same customer often gets entered twice, which splits their orders,
  // their total and their last-paid date across two rows.
  const [mergeOpen, setMergeOpen] = useState(false);
  const [mergeKeepId, setMergeKeepId] = useState<string>("");
  const mergeCandidates = useMemo(
    () => enriched.filter((c) => selectedIds.has(c.id)),
    [enriched, selectedIds]
  );

  const openMerge = () => {
    // Default to the record with the most history, as the one worth keeping.
    const best = [...mergeCandidates].sort(
      (a, b) => b._orders - a._orders || b._total - a._total
    )[0];
    setMergeKeepId(best?.id || "");
    setMergeOpen(true);
  };

  const mergeMut = useMutation({
    mutationFn: () => mergeCustomers(mergeKeepId, mergeCandidates.map((c) => c.id)),
    onSuccess: (res) => {
      queryClient.invalidateQueries({ queryKey: ["customers"] });
      queryClient.invalidateQueries({ queryKey: ["customer-sales-activity"] });
      setMergeOpen(false);
      setSelectedIds(new Set());
      toast.success(
        `Merged ${res.merged} duplicate${res.merged === 1 ? "" : "s"} — ${res.invoices} invoice${res.invoices === 1 ? "" : "s"} moved over`
      );
    },
    onError: (e: any) => toast.error(e.message || "Could not merge these customers"),
  });

  const { sort, toggle, sorted: sortedCustomers } = useSort<CustomerRow>(filtered, {
    name: (r) => r.name,
    contact_person: (r) => r.contact_person,
    email: (r) => r.email,
    phone: (r) => r.phone,
    _lastAgent: (r) => r._lastAgent,
    _lastDate: (r) => r._lastDate || "",
    _orders: (r) => r._orders,
    _total: (r) => r._total,
    city_municipality: (r) => r.city_municipality || "",
    classification: (r) => r.classification || "retail",
    last_follow_up_at: (r) => r.last_follow_up_at || "",
    days_since_follow_up: (r) => {
      const i = getFollowUpInfo(r.last_follow_up_at);
      return i.days ?? Number.MAX_SAFE_INTEGER;
    },
  });

  const createMut = useMutation({
    mutationFn: (data: Partial<Customer>) => createCustomer(data),
    onSuccess: () => { queryClient.invalidateQueries({ queryKey: ["customers"] }); setOpen(false); toast.success("Customer created"); },
    onError: (e: any) => toast.error(e.message),
  });

  const updateMut = useMutation({
    mutationFn: ({ id, data }: { id: string; data: Partial<Customer> }) => updateCustomer(id, data),
    onSuccess: () => { queryClient.invalidateQueries({ queryKey: ["customers"] }); setOpen(false); setEditing(null); toast.success("Updated"); },
  });

  const deleteMut = useMutation({
    mutationFn: deleteCustomer,
    onSuccess: () => { queryClient.invalidateQueries({ queryKey: ["customers"] }); toast.success("Deleted"); },
  });

  const followUpMut = useMutation({
    mutationFn: async ({ customerId, notes }: { customerId: string; notes: string }) => {
      await markFollowedUp(customerId, notes);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["customers"] });
      queryClient.invalidateQueries({ queryKey: ["follow_up_history"] });
      setFollowDialog(null);
      toast.success("Marked as followed up");
    },
    onError: (e: any) => toast.error(e.message || "Failed to record follow-up"),
  });

  const { data: historyEntries = [] } = useQuery({
    queryKey: ["follow_up_history", historyDialog?.id],
    queryFn: () => getFollowUpHistory(historyDialog!.id),
    enabled: !!historyDialog,
  });

  const [ordersDialog, setOrdersDialog] = useState<Customer | null>(null);
  const { data: customerOrders = [], isPending: ordersPending } = useQuery({
    queryKey: ["customer_orders", ordersDialog?.id],
    queryFn: () => getCustomerOrders(ordersDialog!.id),
    enabled: !!ordersDialog,
  });

  const openCreate = () => {
    setEditing(null);
    setOpen(true);
  };
  const openEdit = (c: Customer) => {
    setEditing(c);
    setOpen(true);
  };

  const handleSave = (payload: Partial<Customer>) => {
    if (editing) updateMut.mutate({ id: editing.id, data: payload });
    else createMut.mutate(payload);
  };

  const presetRange = (days: number) => { setDateTo(new Date()); setDateFrom(subDays(new Date(), days)); };

  // Filters that live in the drawer — the count drives the badge on the button
  // so nothing silently stays applied while hidden. Search and the activity
  // chips are excluded: they are visible on the page and speak for themselves.
  const drawerFilterCount = [
    activityFilter !== "all",
    agentFilter !== "all",
    classFilter !== "all",
    sourceFilter !== "all",
    followUpFilter !== "all",
    countryFilter !== "all",
    provinceFilter !== "all",
    cityFilter !== "all",
    tagFilter.length > 0,
    !!dateFrom || !!dateTo,
    !!boughtItemId,
  ].filter(Boolean).length;

  const resetDrawerFilters = () => {
    setActivityFilter("all");
    setAgentFilter("all");
    setClassFilter("all");
    setSourceFilter("all");
    setFollowUpFilter("all");
    setCountryFilter("all");
    setProvinceFilter("all");
    setCityFilter("all");
    setTagFilter([]);
    setBoughtItemId("");
    setDateFrom(undefined);
    setDateTo(undefined);
  };

  const exportLocations = () => {
    const headers = ["Name","Contact","Email","Phone","Country","Province/State","City/Municipality","District","Barangay","Full Address","Postal Code"];
    const rows = sortedCustomers.map((c) => [
      c.name, c.contact_person, c.email, c.phone,
      c.country || "", c.province_state || "", c.city_municipality || "",
      c.district_area || "", c.barangay_village || "",
      c.full_address || c.address || "", c.postal_code || "",
    ]);
    const csv = [headers, ...rows].map((r) => r.map(csvCell).join(",")).join("\n");
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `customer-locations-${format(new Date(), "yyyy-MM-dd")}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    toast.success(`Exported ${rows.length} customers`);
  };

  return (
    <div className="space-y-6">
      <div className="page-toolbar">
        <div className="page-header mb-0">
          <h1 className="page-title">Customers</h1>
          <p className="page-description">
            {filtered.length} customer{filtered.length !== 1 ? "s" : ""}
            {filtered.length !== customers.length ? ` (filtered from ${customers.length})` : ""}
          </p>
        </div>
        <div className="toolbar-actions">
          {selectedIds.size > 0 && (
            <>
              <BulkEditDialog
                selectedIds={Array.from(selectedIds)}
                entityLabel="customers"
                fields={[
                  { key: "contact_person", label: "Contact Person", type: "text" },
                  { key: "email", label: "Email", type: "text" },
                  { key: "phone", label: "Phone", type: "text" },
                  { key: "country", label: "Country", type: "text" },
                  { key: "province_state", label: "Province / State", type: "text" },
                  { key: "city_municipality", label: "City", type: "text" },
                ] as BulkField[]}
                updateOne={async (id, patch) => { await updateCustomer(id, patch as Partial<Customer>); }}
                onSuccess={() => { queryClient.invalidateQueries({ queryKey: ["customers"] }); setSelectedIds(new Set()); }}
              />
              {selectedIds.size > 1 && (
                <Button variant="outline" size="sm" className="h-9" onClick={openMerge}>
                  <Merge className="h-4 w-4 mr-1.5" /> Merge {selectedIds.size}
                </Button>
              )}
              <Button variant="destructive" size="sm" onClick={() => bulkDeleteMut.mutate()} disabled={bulkDeleteMut.isPending}>
                <Trash2 className="h-4 w-4 mr-1" /> Delete {selectedIds.size} selected
              </Button>
            </>
          )}
          <Button variant="outline" size="sm" className="h-9" onClick={exportLocations}>
            <Download className="h-4 w-4 mr-1.5" /> Export Locations
          </Button>
          <Button onClick={openCreate} className="rounded-lg h-9 px-4 text-sm font-medium">
            <Plus className="h-4 w-4 mr-1.5" /> Add Customer
          </Button>
        </div>
      </div>

      {/* Active means "paid for an order in the last 30 days". A customer who
          has never paid sits in Inactive: an unpaid order is money owed, which
          the Receivables page chases, not a sign of recent business. */}
      <div className="flex items-center gap-5 border-b sm:gap-7">
        {([
          { v: "all", l: "All", n: tabCounts.all },
          { v: "active", l: "Active", n: tabCounts.active },
          { v: "inactive", l: "Inactive", n: tabCounts.inactive },
        ] as { v: CustomerTab; l: string; n: number }[]).map((t) => (
          <button
            key={t.v}
            type="button"
            onClick={() => setTab(t.v)}
            className={cn(
              // -mb-px pulls the underline onto the container's border so the
              // active tab reads as continuous with the table below it.
              "-mb-px flex items-center gap-2 border-b-2 pb-2.5 text-sm transition-colors",
              tab === t.v
                ? "border-primary font-medium text-foreground"
                : "border-transparent text-muted-foreground hover:text-foreground",
            )}
          >
            {t.l}
            <span
              className={cn(
                "rounded-full px-1.5 py-px text-[11px] tabular-nums",
                tab === t.v ? "bg-primary/10 text-primary" : "bg-muted text-muted-foreground",
              )}
            >
              {t.n}
            </span>
          </button>
        ))}
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <div className="relative max-w-sm flex-1 min-w-[200px]">
          <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input placeholder="Search customers..." value={search} onChange={(e) => setSearch(e.target.value)} className="pl-9" />
        </div>



        {/* Everything else lives in the drawer. Search and the activity chips
            are what this page is opened for; the other seven filters were three
            rows of chrome standing between you and the first customer. */}
        <Sheet open={filtersOpen} onOpenChange={setFiltersOpen}>
          <SheetTrigger asChild>
            <Button variant="outline" size="sm" className="h-8 text-xs">
              <SlidersHorizontal className="h-3.5 w-3.5 mr-1.5" />
              Filters
              {drawerFilterCount > 0 && (
                <span className="ml-1.5 rounded-full bg-primary px-1.5 text-[10px] font-semibold text-primary-foreground">
                  {drawerFilterCount}
                </span>
              )}
            </Button>
          </SheetTrigger>
          <SheetContent className="w-full sm:max-w-md overflow-y-auto">
            <SheetHeader>
              <SheetTitle>Filters</SheetTitle>
            </SheetHeader>
            <div className="mt-4 space-y-4">
              <div className="space-y-1.5">
                <Label className="text-xs font-medium">Bought item</Label>
                <div className="flex items-center gap-1">
                  <ItemSearch
                    items={items}
                    value={boughtItemId}
                    onChange={(id) => setBoughtItemId(id)}
                    placeholder="Any item — search by SKU or name..."
                    showVariations={false}
                    className="flex-1"
                  />
                  {boughtItemId && (
                    <Button variant="ghost" size="icon" className="h-8 w-8 shrink-0" onClick={() => setBoughtItemId("")} aria-label="Clear bought item">
                      <X className="h-3.5 w-3.5" />
                    </Button>
                  )}
                </div>
                {boughtItemId && (
                  <p className="text-xs text-muted-foreground">
                    {boughtLoading && !boughtByCustomer
                      ? "Looking up invoices…"
                      : `${boughtByCustomer?.size ?? 0} customer${boughtByCustomer?.size === 1 ? "" : "s"} bought this${fromStr || toStr ? " in the dates below" : ""}. Cancelled and draft invoices don't count.`}
                  </p>
                )}
              </div>

              <div className="space-y-1.5">
                <Label className="text-xs font-medium">Paid within</Label>
                <Select value={activityFilter} onValueChange={(v) => setActivityFilter(v as "all" | ActivityBucket)}>
                  <SelectTrigger className="h-9 text-sm"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {ACTIVITY_PRESETS.map((pre) => (
                      <SelectItem key={pre.v} value={pre.v}>{pre.v === "all" ? "Any time" : pre.l}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-1.5">
                <Label className="text-xs font-medium">Sales agent</Label>
                <FilterCombobox value={agentFilter} onChange={setAgentFilter} options={agentOptions} allLabel="All agents" placeholder="Search agent..." className="h-9 text-sm w-full" emptyText="No agents" />
              </div>

              <div className="space-y-1.5">
                <Label className="text-xs font-medium">Type</Label>
                <Select value={classFilter} onValueChange={(v) => setClassFilter(v as typeof classFilter)}>
                  <SelectTrigger className="h-9 text-sm"><SelectValue placeholder="Classification" /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">All types</SelectItem>
                    {CLASSIFICATIONS.map((c) => (
                      <SelectItem key={c.value} value={c.value}>{c.label}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-1.5">
                <Label className="text-xs font-medium">Source</Label>
                <Select value={sourceFilter} onValueChange={setSourceFilter}>
                  <SelectTrigger className="h-9 text-sm"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">All sources</SelectItem>
                    <SelectItem value="direct">Direct (sales agent)</SelectItem>
                    <SelectItem value="via">Via any reseller</SelectItem>
                    {resellers.map((r) => (
                      <SelectItem key={r.id} value={r.id}>Via {r.name}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-1.5">
                <Label className="text-xs font-medium">Follow-ups</Label>
                <Select value={followUpFilter} onValueChange={(v) => setFollowUpFilter(v as typeof followUpFilter)}>
                  <SelectTrigger className="h-9 text-sm"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">All follow-ups</SelectItem>
                    <SelectItem value="active">Active (≤14d)</SelectItem>
                    <SelectItem value="needs">Pending</SelectItem>
                    <SelectItem value="never">Missed</SelectItem>
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-1.5">
                <Label className="text-xs font-medium">Location</Label>
                <FilterCombobox value={countryFilter} onChange={(v) => { setCountryFilter(v); setProvinceFilter("all"); setCityFilter("all"); }} options={countryOptions} allLabel="All countries" placeholder="Search country..." className="h-9 text-sm w-full" emptyText="No countries" />
                <FilterCombobox value={provinceFilter} onChange={(v) => { setProvinceFilter(v); setCityFilter("all"); }} options={provinceOptions} allLabel="All provinces" placeholder="Search province..." className="h-9 text-sm w-full" emptyText="No provinces" />
                <FilterCombobox value={cityFilter} onChange={setCityFilter} options={cityOptions} allLabel="All cities" placeholder="Search city..." className="h-9 text-sm w-full" emptyText="No cities" />
              </div>

              <div className="space-y-1.5">
                <Label className="text-xs font-medium">Tags</Label>
                <TagsFilter value={tagFilter} onChange={setTagFilter} options={tagOptions} />
              </div>

              <div className="space-y-1.5">
                <Label className="text-xs font-medium">Last order between</Label>
                <div className="flex items-center gap-1">
                  <Popover>
                    <PopoverTrigger asChild>
                      <Button variant="outline" size="sm" className={cn("h-9 text-xs flex-1 justify-start", !dateFrom && "text-muted-foreground")}>
                        <CalendarIcon className="h-3 w-3 mr-1" />
                        {dateFrom ? format(dateFrom, "MMM d, yyyy") : "From"}
                      </Button>
                    </PopoverTrigger>
                    <PopoverContent className="w-auto p-0" align="start">
                      <Calendar mode="single" selected={dateFrom} onSelect={setDateFrom} initialFocus className="p-3 pointer-events-auto" />
                    </PopoverContent>
                  </Popover>
                  <span className="text-xs text-muted-foreground">—</span>
                  <Popover>
                    <PopoverTrigger asChild>
                      <Button variant="outline" size="sm" className={cn("h-9 text-xs flex-1 justify-start", !dateTo && "text-muted-foreground")}>
                        <CalendarIcon className="h-3 w-3 mr-1" />
                        {dateTo ? format(dateTo, "MMM d, yyyy") : "To"}
                      </Button>
                    </PopoverTrigger>
                    <PopoverContent className="w-auto p-0" align="end">
                      <Calendar mode="single" selected={dateTo} onSelect={setDateTo} initialFocus className="p-3 pointer-events-auto" />
                    </PopoverContent>
                  </Popover>
                </div>
                <div className="flex items-center gap-1 pt-1">
                  <Button variant="ghost" size="sm" className="h-7 text-xs" onClick={() => presetRange(7)}>7d</Button>
                  <Button variant="ghost" size="sm" className="h-7 text-xs" onClick={() => presetRange(30)}>30d</Button>
                  <Button variant="ghost" size="sm" className="h-7 text-xs" onClick={() => presetRange(90)}>90d</Button>
                  {(dateFrom || dateTo) && (
                    <Button variant="ghost" size="sm" className="h-7 text-xs" onClick={() => { setDateFrom(undefined); setDateTo(undefined); }}>
                      <X className="h-3.5 w-3.5 mr-1" /> Clear
                    </Button>
                  )}
                </div>
              </div>
            </div>
            <SheetFooter className="mt-6">
              <Button variant="outline" onClick={resetDrawerFilters} disabled={drawerFilterCount === 0}>
                Clear all
              </Button>
            </SheetFooter>
          </SheetContent>
        </Sheet>

        {boughtItem && (
          <Badge variant="secondary" className="h-7 gap-1 pl-2.5 pr-1 text-xs font-normal">
            Bought: <span className="font-medium">{boughtItem.name}</span>
            <button type="button" onClick={() => setBoughtItemId("")} className="ml-0.5 rounded p-0.5 hover:bg-background/60" aria-label="Clear bought item">
              <X className="h-3 w-3" />
            </button>
          </Badge>
        )}

        <div className="ml-auto hidden md:block">
          <ColumnVisibilityMenu columns={CUSTOMER_COLUMNS} visible={colVisible} onToggle={toggleCol} onReset={resetCols} />
        </div>
      </div>

      <CustomerFormDialog
        open={open}
        onOpenChange={setOpen}
        editing={editing}
        customers={customers as Customer[]}
        onSave={handleSave}
        saving={createMut.isPending || updateMut.isPending}
      />

      {/* Desktop / tablet table */}
      <div className="data-table-wrapper hidden md:block">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="w-10">
                <Checkbox checked={filtered.length > 0 && filtered.every((c) => selectedIds.has(c.id))} onCheckedChange={toggleAll} />
              </TableHead>
              <SortableHeader sortKey="name" label="Name" sort={sort} onToggle={toggle} className="w-[180px]" />
              {showCol("type") && <SortableHeader sortKey="classification" label="Type" sort={sort} onToggle={toggle} />}
              {showCol("tags") && <TableHead className="text-xs">Tags</TableHead>}
              {showCol("contact") && <SortableHeader sortKey="contact_person" label="Contact" sort={sort} onToggle={toggle} />}
              {showCol("email") && <SortableHeader sortKey="email" label="Email" sort={sort} onToggle={toggle} />}
              {showCol("phone") && <SortableHeader sortKey="phone" label="Phone" sort={sort} onToggle={toggle} />}
              {showCol("location") && <SortableHeader sortKey="city_municipality" label="Location" sort={sort} onToggle={toggle} />}
              {showCol("agent") && <SortableHeader sortKey="_lastAgent" label="Sales Agent" sort={sort} onToggle={toggle} />}
              {showCol("lastOrder") && <SortableHeader sortKey="_lastDate" label="Last Paid" sort={sort} onToggle={toggle} />}
              {showCol("activity") && <TableHead className="text-xs">Activity</TableHead>}
              {showCol("followUp") && <SortableHeader sortKey="last_follow_up_at" label="Last Follow-up" sort={sort} onToggle={toggle} />}
              {showCol("orders") && <SortableHeader sortKey="_orders" label="# Orders" sort={sort} onToggle={toggle} align="right" />}
              {showCol("total") && <SortableHeader sortKey="_total" label="Total ₱" sort={sort} onToggle={toggle} align="right" />}
              <TableHead className="text-xs text-right w-32 sticky right-0 bg-background shadow-[-4px_0_6px_-4px_rgba(0,0,0,0.08)]">Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {isLoading ? (
              <TableRow>
                <TableCell colSpan={20} className="h-32 text-center">
                  <div className="flex justify-center">
                    <div className="h-5 w-5 border-2 border-primary border-t-transparent rounded-full animate-spin" />
                  </div>
                </TableCell>
              </TableRow>
            ) : sortedCustomers.length === 0 ? (
              <TableRow>
                <TableCell colSpan={20}>
                  <div className="empty-state">
                    <Users className="empty-state-icon" />
                    <p className="text-sm">No customers match</p>
                  </div>
                </TableCell>
              </TableRow>
            ) : (
              sortedCustomers.map((c) => {
                const activity = activityFromDays(c._daysSince);
                const locChip = locationChipFor(c);
                const cls = classificationMeta(c.classification);
                const fu = getFollowUpInfo(c.last_follow_up_at);
                const rowBg = selectedIds.has(c.id) ? "bg-muted/40" : "bg-background hover:bg-muted/30";
                return (
                  <TableRow key={c.id} className={rowBg}>
                    <TableCell>
                      <Checkbox checked={selectedIds.has(c.id)} onCheckedChange={() => toggleOne(c.id)} />
                    </TableCell>
                    {/* The name is what you scan a customer list for, so it sits
                        a step above the rest of the row rather than level with it. */}
                    <TableCell className="font-medium max-w-[220px]">
                      <div className="flex items-center gap-2">
                        <span className={cn("h-1.5 w-1.5 rounded-full shrink-0", fu.dotClass)} title={fu.label} />
                        <div className="min-w-0">
                          {/* The name is the obvious thing to click for "what has
                              this customer bought", so it opens the orders. */}
                          <button
                            type="button"
                            onClick={() => setOrdersDialog(c)}
                            className="block max-w-full truncate text-left text-[15px] leading-snug hover:text-primary hover:underline"
                            title="Order history"
                          >
                            {c.name}
                          </button>
                          {!showCol("contact") && c.contact_person && (
                            <div className="text-[11px] text-muted-foreground truncate">{c.contact_person}</div>
                          )}
                          {c.reseller_id && (
                            <div className="text-[11px] text-amber-700 dark:text-amber-400 truncate">
                              via {customerNameById.get(c.reseller_id) ?? "reseller"}
                            </div>
                          )}
                        </div>
                      </div>
                    </TableCell>
                    {showCol("type") && (
                      <TableCell>
                        <Badge variant="outline" className={cn("text-[10px] font-medium whitespace-nowrap", cls.className)}>{cls.label}</Badge>
                      </TableCell>
                    )}
                    {showCol("tags") && (
                      <TableCell className="text-sm">
                        {(c.tags && c.tags.length > 0) ? (
                          <div className="flex flex-wrap gap-1 max-w-[200px]">
                            {c.tags.slice(0, 3).map((t) => (
                              <Badge key={tagKey(t)} variant="secondary" className="text-[10px] font-medium gap-1 whitespace-nowrap">
                                <TagIcon className="h-2.5 w-2.5" />
                                {t}
                              </Badge>
                            ))}
                            {c.tags.length > 3 && (
                              <span className="text-[10px] text-muted-foreground">+{c.tags.length - 3}</span>
                            )}
                          </div>
                        ) : (
                          <span className="text-muted-foreground text-xs">—</span>
                        )}
                      </TableCell>
                    )}
                    {showCol("contact") && (
                      <TableCell className="text-sm text-muted-foreground">{c.contact_person || "—"}</TableCell>
                    )}
                    {showCol("email") && (
                      <TableCell className="text-sm text-muted-foreground truncate max-w-[200px]">{c.email || "—"}</TableCell>
                    )}
                    {showCol("phone") && (
                      <TableCell className="text-sm">{c.phone || "—"}</TableCell>
                    )}
                    {showCol("location") && (
                      <TableCell className="text-sm">
                        {locChip ? (
                          <Badge variant="outline" className="text-[10px] font-medium gap-1 max-w-[180px]">
                            <MapPin className="h-3 w-3 shrink-0" />
                            <span className="truncate">{locChip}</span>
                          </Badge>
                        ) : (
                          <span className="text-muted-foreground text-xs">—</span>
                        )}
                      </TableCell>
                    )}
                    {showCol("agent") && (
                      <TableCell className="text-sm">{c._lastAgent || "—"}</TableCell>
                    )}
                    {showCol("lastOrder") && (
                      <TableCell className="text-sm">
                        {c._lastDate ? (
                          <span>
                            {format(new Date(c._lastDate), "MMM d, yyyy")}
                            <span className="text-xs text-muted-foreground ml-1">({c._daysSince}d)</span>
                          </span>
                        ) : (
                          <span className="text-muted-foreground">—</span>
                        )}
                      </TableCell>
                    )}
                    {showCol("activity") && (
                      <TableCell>
                        <span
                          className="inline-flex items-center gap-1.5 whitespace-nowrap text-xs"
                          title={c._daysSince === null ? "No paid orders yet" : `Last paid ${c._daysSince} days ago`}
                        >
                          <span className={cn("h-1.5 w-1.5 rounded-full shrink-0", activity.dotClass)} />
                          <span className={activity.bucket === "never" ? "text-muted-foreground" : ""}>{activity.label}</span>
                        </span>
                      </TableCell>
                    )}
                    {/* A red badge on every row made the whole column read as an
                        alarm. The date is what you want at a glance; the dot
                        carries the warning, and hovering gives the timestamp. */}
                    {showCol("followUp") && (
                      <TableCell className="text-sm">
                        {c.last_follow_up_at ? (
                          <span
                            className="inline-flex items-center gap-1.5 whitespace-nowrap text-xs"
                            title={`Followed up ${format(new Date(c.last_follow_up_at), "MMM d, yyyy HH:mm")}`}
                          >
                            <span className={cn("h-1.5 w-1.5 rounded-full shrink-0", fu.dotClass)} />
                            <span className={fu.status === "needs" ? "text-destructive" : ""}>
                              {fu.days === 0 ? "Today" : `${fu.days}d ago`}
                            </span>
                          </span>
                        ) : (
                          <span className="text-xs text-muted-foreground">Never</span>
                        )}
                      </TableCell>
                    )}
                    {showCol("orders") && (
                      <TableCell className="text-sm text-right font-medium">{c._orders || "—"}</TableCell>
                    )}
                    {showCol("total") && (
                      <TableCell className="text-sm text-right font-semibold">{c._total ? peso(c._total) : "—"}</TableCell>
                    )}
                    <TableCell className={cn("text-right sticky right-0 shadow-[-4px_0_6px_-4px_rgba(0,0,0,0.08)]", rowBg)}>
                      <div className="flex justify-end gap-0.5">
                        <Button variant="ghost" size="icon" onClick={() => setFollowDialog({ customer: c, notes: "" })} className="h-7 w-7 rounded-md" title="Mark as followed up">
                          <BellRing className="h-3.5 w-3.5 text-primary" />
                        </Button>
                        <Button variant="ghost" size="icon" onClick={() => setOrdersDialog(c)} className="h-7 w-7 rounded-md" title="Order history">
                          <Receipt className="h-3.5 w-3.5 text-muted-foreground" />
                        </Button>
                        <Button asChild variant="ghost" size="icon" className="h-7 w-7 rounded-md" title="Their prices">
                          <Link to={`/customer-pricing?customer=${c.id}`}><Tag className="h-3.5 w-3.5 text-muted-foreground" /></Link>
                        </Button>
                        <Button variant="ghost" size="icon" onClick={() => setHistoryDialog(c)} className="h-7 w-7 rounded-md" title="Follow-up history">
                          <History className="h-3.5 w-3.5 text-muted-foreground" />
                        </Button>
                        <Button variant="ghost" size="icon" onClick={() => openEdit(c)} className="h-7 w-7 rounded-md" title="Edit">
                          <Pencil className="h-3.5 w-3.5 text-muted-foreground" />
                        </Button>
                        <Button variant="ghost" size="icon" onClick={() => deleteMut.mutate(c.id)} className="h-7 w-7 rounded-md" title="Delete">
                          <Trash2 className="h-3.5 w-3.5 text-muted-foreground" />
                        </Button>
                      </div>
                    </TableCell>
                  </TableRow>
                );
              })
            )}
          </TableBody>
        </Table>
      </div>

      {/* Mobile card list */}
      <div className="md:hidden space-y-2">
        {isLoading ? (
          <div className="flex justify-center py-10">
            <div className="h-5 w-5 border-2 border-primary border-t-transparent rounded-full animate-spin" />
          </div>
        ) : sortedCustomers.length === 0 ? (
          <div className="empty-state py-10">
            <Users className="empty-state-icon" />
            <p className="text-sm">No customers match</p>
          </div>
        ) : (
          sortedCustomers.map((c) => {
            const activity = activityFromDays(c._daysSince);
            const locChip = locationChipFor(c);
            const cls = classificationMeta(c.classification);
            const fu = getFollowUpInfo(c.last_follow_up_at);
            // One badge, not three. A missed or pending follow-up is the thing
            // you act on, so it wins; otherwise the order activity speaks.
            const status = fu.status === "never" || fu.status === "needs" ? fu : activity;
            // Only render what the customer actually has. A brand-new customer
            // used to spend half a card showing four labels over three dashes.
            const identity = [cls.label, locChip, c.contact_person].filter(Boolean);
            const order = [
              c._lastAgent,
              c._lastDate ? format(new Date(c._lastDate), "MMM d, yyyy") : null,
            ].filter(Boolean);
            return (
              <div key={c.id} className={cn("rounded-lg border px-3 py-2.5", selectedIds.has(c.id) ? "bg-muted/40" : "bg-card")}>
                <div className="flex items-start gap-2">
                  <Checkbox className="mt-0.5 shrink-0" checked={selectedIds.has(c.id)} onCheckedChange={() => toggleOne(c.id)} />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-start justify-between gap-2">
                      <button
                        type="button"
                        onClick={() => setOrdersDialog(c)}
                        className="min-w-0 break-words text-left text-sm font-medium leading-snug hover:text-primary hover:underline"
                      >
                        {c.name}
                        {c.reseller_id && (
                          <span className="block text-[11px] font-normal text-amber-700 dark:text-amber-400">
                            via {customerNameById.get(c.reseller_id) ?? "reseller"}
                          </span>
                        )}
                      </button>
                      <Badge variant="outline" className={cn("text-[10px] font-medium shrink-0 whitespace-nowrap", status.className)}>
                        {status.label}
                      </Badge>
                    </div>

                    {identity.length > 0 && (
                      <div className="text-[11px] text-muted-foreground truncate mt-0.5">
                        {identity.join(" \u00b7 ")}
                      </div>
                    )}

                    {(order.length > 0 || !!c._total) && (
                      <div className="text-[11px] text-muted-foreground truncate mt-0.5">
                        {order.join(" \u00b7 ")}
                        {order.length > 0 && !!c._total && " \u00b7 "}
                        {!!c._total && <span className="font-semibold text-foreground">{peso(c._total)}</span>}
                      </div>
                    )}
                  </div>
                </div>

                <div className="flex items-center justify-end gap-1 mt-2 pt-2 border-t">
                  <Button variant="ghost" size="sm" onClick={() => setFollowDialog({ customer: c, notes: "" })} className="h-8 px-2 text-xs">
                    <BellRing className="h-4 w-4 text-primary mr-1" /> Follow up
                  </Button>
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button variant="ghost" size="sm" className="h-8 w-8 p-0" title="More">
                        <MoreHorizontal className="h-4 w-4 text-muted-foreground" />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      <DropdownMenuItem asChild>
                        <Link to={`/customer-pricing?customer=${c.id}`}>
                          <Tag className="h-4 w-4 mr-2 text-muted-foreground" /> Prices
                        </Link>
                      </DropdownMenuItem>
                      <DropdownMenuItem onClick={() => setOrdersDialog(c)}>
                        <Receipt className="h-4 w-4 mr-2 text-muted-foreground" /> Order history
                      </DropdownMenuItem>
                      <DropdownMenuItem onClick={() => setHistoryDialog(c)}>
                        <History className="h-4 w-4 mr-2 text-muted-foreground" /> Follow-up history
                      </DropdownMenuItem>
                      <DropdownMenuItem onClick={() => openEdit(c)}>
                        <Pencil className="h-4 w-4 mr-2 text-muted-foreground" /> Edit
                      </DropdownMenuItem>
                      <DropdownMenuItem onClick={() => deleteMut.mutate(c.id)} className="text-destructive focus:text-destructive">
                        <Trash2 className="h-4 w-4 mr-2" /> Delete
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* Mark as followed up */}
      <Dialog open={!!followDialog} onOpenChange={(o) => !o && setFollowDialog(null)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="text-lg">Mark as Followed Up</DialogTitle>
          </DialogHeader>
          {followDialog && (
            <div className="space-y-3 pt-2">
              <p className="text-sm text-muted-foreground">
                Recording a follow-up for <span className="font-medium text-foreground">{followDialog.customer.name}</span> at{" "}
                <span className="font-medium text-foreground">{format(new Date(), "MMM d, yyyy HH:mm")}</span>.
              </p>
              <div className="space-y-1.5">
                <Label className="text-xs font-medium">Notes (optional)</Label>
                <Textarea
                  rows={3}
                  value={followDialog.notes}
                  onChange={(e) => setFollowDialog({ ...followDialog, notes: e.target.value })}
                  placeholder="What did you discuss? Next steps?"
                />
              </div>
              <div className="flex justify-end gap-2">
                <Button variant="outline" onClick={() => setFollowDialog(null)}>Cancel</Button>
                <Button
                  onClick={() => followUpMut.mutate({ customerId: followDialog.customer.id, notes: followDialog.notes })}
                  disabled={followUpMut.isPending}
                >
                  <BellRing className="h-4 w-4 mr-1.5" />
                  Record Follow-up
                </Button>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>

      {/* History */}
      <Dialog open={!!ordersDialog} onOpenChange={(o) => !o && setOrdersDialog(null)}>
        <DialogContent className="sm:max-w-2xl max-h-[80vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="text-lg">Order History · {ordersDialog?.name}</DialogTitle>
          </DialogHeader>
          {ordersPending ? (
            <div className="flex justify-center py-10">
              <div className="h-5 w-5 animate-spin rounded-full border-2 border-primary border-t-transparent" />
            </div>
          ) : customerOrders.length === 0 ? (
            <div className="empty-state py-8">
              <Receipt className="empty-state-icon" />
              <p className="text-sm">No orders yet</p>
            </div>
          ) : (
            <div className="space-y-2 pt-1">
              <p className="text-xs text-muted-foreground">
                {customerOrders.length} order{customerOrders.length === 1 ? "" : "s"} ·{" "}
                {peso(customerOrders.reduce((sum, o) => sum + o.total_amount, 0))} total
              </p>
              {customerOrders.map((o) => (
                <div key={o.id} className="rounded-lg border bg-card">
                  <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 border-b px-3 py-2">
                    <div className="flex items-baseline gap-2 min-w-0">
                      <span className="tabular-nums text-sm font-medium">{docNo(o.invoice_number)}</span>
                      <Badge variant="outline" className="text-[10px] font-medium capitalize whitespace-nowrap">
                        {o.status.replace(/_/g, " ")}
                      </Badge>
                    </div>
                    <div className="text-xs text-muted-foreground">
                      {format(new Date(o.invoice_date), "MMM d, yyyy")}
                      {/* Only worth showing when it differs from the order date. */}
                      {o.paid_on && o.paid_on !== o.invoice_date && ` · paid ${format(new Date(o.paid_on), "MMM d, yyyy")}`}
                    </div>
                  </div>
                  <div className="divide-y">
                    {o.items.length === 0 ? (
                      <div className="px-3 py-2 text-xs text-muted-foreground">No items on this invoice</div>
                    ) : (
                      o.items.map((li) => (
                        <div key={li.id} className="flex items-baseline justify-between gap-3 px-3 py-1.5 text-sm">
                          <span className="min-w-0 break-words">
                            <span className="text-muted-foreground tabular-nums">{li.quantity}×</span> {li.name}
                          </span>
                          <span className="shrink-0 tabular-nums text-muted-foreground">
                            {peso(li.quantity * li.unit_price)}
                          </span>
                        </div>
                      ))
                    )}
                  </div>
                  <div className="flex justify-between border-t px-3 py-2 text-sm">
                    <span className="text-muted-foreground">Total</span>
                    <span className="font-semibold tabular-nums">{peso(o.total_amount)}</span>
                  </div>
                </div>
              ))}
            </div>
          )}
          {ordersDialog && <CustomerPricesList customerId={ordersDialog.id} />}
          {ordersDialog && <CustomerWarrantyList customerId={ordersDialog.id} />}
        </DialogContent>
      </Dialog>

      <Dialog open={!!historyDialog} onOpenChange={(o) => !o && setHistoryDialog(null)}>
        <DialogContent className="sm:max-w-2xl max-h-[80vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="text-lg">Follow-up History · {historyDialog?.name}</DialogTitle>
          </DialogHeader>
          {historyEntries.length === 0 ? (
            <div className="empty-state py-8">
              <History className="empty-state-icon" />
              <p className="text-sm">No follow-ups recorded yet</p>
            </div>
          ) : (
            <div className="space-y-2 pt-2">
              {historyEntries.map((e) => (
                <div key={e.id} className="flex items-start gap-3 rounded-lg border bg-card p-3">
                  <BellRing className="h-4 w-4 text-primary mt-0.5 shrink-0" />
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <span className="text-sm font-medium">{format(new Date(e.followed_up_at), "MMM d, yyyy HH:mm")}</span>
                      <span className="text-xs text-muted-foreground">{e.user_email || e.sales_agent || "—"}</span>
                    </div>
                    {e.notes && <p className="text-sm text-muted-foreground mt-1 whitespace-pre-wrap">{e.notes}</p>}
                  </div>
                </div>
              ))}
            </div>
          )}
        </DialogContent>
      </Dialog>

      {/* Merge duplicates. One record is kept and the rest are folded into it,
          so every order, quotation and fixed price follows along. */}
      <Dialog open={mergeOpen} onOpenChange={(o) => !o && setMergeOpen(false)}>
        <DialogContent className="sm:max-w-2xl max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="text-lg">Merge {mergeCandidates.length} customers</DialogTitle>
          </DialogHeader>
          <p className="text-sm text-muted-foreground">
            Pick the record to keep. The others are folded into it — their orders,
            quotations, receivables, follow-ups and fixed prices all move across,
            and any detail the kept record is missing is copied over. The duplicate
            records are then removed.
          </p>
          <div className="space-y-2 pt-1">
            {mergeCandidates.map((c) => {
              const keep = c.id === mergeKeepId;
              return (
                <button
                  key={c.id}
                  type="button"
                  onClick={() => setMergeKeepId(c.id)}
                  className={cn(
                    "w-full text-left rounded-lg border p-3 transition-colors",
                    keep ? "border-primary bg-primary/5 ring-1 ring-primary/30" : "bg-card hover:bg-muted/40"
                  )}
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-sm font-semibold truncate">{c.name}</span>
                        {keep && <Badge className="text-[10px] px-1.5 py-0">Keep this one</Badge>}
                      </div>
                      {c.contact_person && (
                        <p className="text-xs text-muted-foreground truncate">{c.contact_person}</p>
                      )}
                      <p className="text-xs text-muted-foreground mt-1">
                        {c._orders} order{c._orders === 1 ? "" : "s"} · last paid{" "}
                        {c._lastDate ? format(new Date(c._lastDate), "MMM d, yyyy") : "never"}
                        {c.phone ? ` · ${c.phone}` : ""}
                      </p>
                    </div>
                    <span className="text-sm font-semibold shrink-0">{peso(c._total)}</span>
                  </div>
                </button>
              );
            })}
          </div>
          <div className="flex items-center justify-between gap-3 pt-2 flex-wrap">
            <p className="text-xs text-muted-foreground">
              This cannot be undone.
            </p>
            <div className="flex items-center gap-2">
              <Button variant="outline" size="sm" onClick={() => setMergeOpen(false)}>Cancel</Button>
              <Button
                size="sm"
                onClick={() => mergeMut.mutate()}
                disabled={!mergeKeepId || mergeCandidates.length < 2 || mergeMut.isPending}
              >
                <Merge className="h-4 w-4 mr-1.5" />
                {mergeMut.isPending ? "Merging..." : `Merge into ${mergeCandidates.find((c) => c.id === mergeKeepId)?.name || "selected"}`}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
