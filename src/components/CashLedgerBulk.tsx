import { Fragment, useMemo, useRef, useState } from "react";
import * as XLSX from "xlsx";
import { AlertCircle, Check, FileSpreadsheet, Pencil, Upload } from "lucide-react";
import { toast } from "sonner";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { CategorySelect } from "@/components/CategorySelect";
import { DateField } from "@/components/DateField";
import { bulkCreateCashTransactions, bulkUpdateCashTransactions } from "@/lib/api";
import { CASH_TEMPLATE_HEADERS, cashKey, parseCashSheet, type CashUploadRow } from "@/lib/cash-upload";
import { peso } from "@/lib/currency";
import { isForeign } from "@/lib/fx";
import type { CashAccount, CashTransaction } from "@/types/database";

// ---------------------------------------------------------------------------
// Editing many lines at once
// ---------------------------------------------------------------------------

const KEEP = "__keep__";

interface BulkEditProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The ticked lines still on screen. */
  selected: CashTransaction[];
  accounts: CashAccount[];
  onDone: () => void;
}

/**
 * One change applied to every ticked line. A field left blank stays as each
 * line has it; only what is filled in is changed.
 */
export function BulkEditTransactionsDialog({ open, onOpenChange, selected, accounts, onDone }: BulkEditProps) {
  const [accountId, setAccountId] = useState(KEEP);
  const [date, setDate] = useState("");
  const [category, setCategory] = useState("");
  const [payee, setPayee] = useState("");
  const [reference, setReference] = useState("");
  const [notes, setNotes] = useState("");
  const [saving, setSaving] = useState(false);

  const reset = () => { setAccountId(KEEP); setDate(""); setCategory(""); setPayee(""); setReference(""); setNotes(""); };

  // Moving lines between accounts only within one currency: a USD amount
  // moved into a peso account would be read as pesos.
  const accountById = useMemo(() => new Map(accounts.map((a) => [a.id, a])), [accounts]);
  const currencies = new Set(selected.map((t) => accountById.get(t.account_id)?.currency ?? "PHP"));
  const sameCurrency = currencies.size === 1;
  const currency = [...currencies][0];
  const moveTargets = sameCurrency ? accounts.filter((a) => (a.currency ?? "PHP") === currency && a.is_active !== false) : [];
  const hasForeign = selected.some((t) => { const a = accountById.get(t.account_id); return a ? isForeign(a) : false; });

  const patch = {
    ...(accountId !== KEEP ? { account_id: accountId } : {}),
    ...(date ? { txn_date: date } : {}),
    ...(category ? { category } : {}),
    ...(payee.trim() ? { payee: payee.trim() } : {}),
    ...(reference.trim() ? { reference: reference.trim() } : {}),
    ...(notes.trim() ? { notes: notes.trim() } : {}),
  };
  const changes = Object.keys(patch).length;

  const save = async () => {
    if (!changes) return;
    setSaving(true);
    try {
      const n = await bulkUpdateCashTransactions(selected.map((t) => t.id), patch);
      toast.success(`${n} entr${n === 1 ? "y" : "ies"} updated`);
      if (n < selected.length) toast.error(`${selected.length - n} could not be changed — you may not have access to those accounts`);
      reset();
      onOpenChange(false);
      onDone();
    } catch (e: any) {
      toast.error(e?.message || "Could not save");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) reset(); onOpenChange(o); }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2"><Pencil className="h-4 w-4" /> Edit {selected.length} entr{selected.length === 1 ? "y" : "ies"}</DialogTitle>
          <DialogDescription>Fill in only what should change. Anything left blank stays as each entry has it.</DialogDescription>
        </DialogHeader>
        <div className="grid gap-3">
          <div className="space-y-1.5">
            <Label className="text-xs font-medium">Account</Label>
            <Select value={accountId} onValueChange={setAccountId} disabled={!sameCurrency}>
              <SelectTrigger className="h-9"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value={KEEP}>Keep as is</SelectItem>
                {moveTargets.map((a) => <SelectItem key={a.id} value={a.id}>{a.name}</SelectItem>)}
              </SelectContent>
            </Select>
            {!sameCurrency && <p className="text-[11px] text-muted-foreground">The ticked entries are in different currencies, so they can't be moved together.</p>}
            {sameCurrency && hasForeign && <p className="text-[11px] text-muted-foreground">Only {currency} accounts are listed, so the amounts stay right.</p>}
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label className="text-xs font-medium">Date</Label>
              <DateField value={date} onChange={setDate} />
            </div>
            <div className="space-y-1.5">
              <Label className="text-xs font-medium">Category</Label>
              <CategorySelect expensesOnly placeholder="Keep as is" value={category} onChange={setCategory} />
            </div>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label className="text-xs font-medium">Payee / Source</Label>
              <Input value={payee} onChange={(e) => setPayee(e.target.value)} placeholder="Keep as is" className="h-9" />
            </div>
            <div className="space-y-1.5">
              <Label className="text-xs font-medium">Reference</Label>
              <Input value={reference} onChange={(e) => setReference(e.target.value)} placeholder="Keep as is" className="h-9" />
            </div>
          </div>
          <div className="space-y-1.5">
            <Label className="text-xs font-medium">Notes</Label>
            <Input value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Keep as is" className="h-9" />
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button onClick={save} disabled={!changes || saving}>
            {saving ? "Saving…" : changes ? `Update ${selected.length} entr${selected.length === 1 ? "y" : "ies"}` : "Nothing to change"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Uploading many lines from a sheet
// ---------------------------------------------------------------------------

interface UploadProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  accounts: CashAccount[];
  /** Lines already in the ledger, so a statement uploaded twice is not entered twice. */
  txns: CashTransaction[];
  /** The account the page is filtered to, used for rows with no Account. */
  defaultAccountId: string | null;
  onDone: () => void;
}

export function CashBulkUploadDialog({ open, onOpenChange, accounts, txns, defaultAccountId, onDone }: UploadProps) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [rows, setRows] = useState<CashUploadRow[]>([]);
  const [fileName, setFileName] = useState("");
  const [uploading, setUploading] = useState(false);
  // Locked on the first click, before anything is awaited.
  const lock = useRef(false);

  const reset = () => { setRows([]); setFileName(""); };
  const defaultAccount = defaultAccountId ? accounts.find((a) => a.id === defaultAccountId) : null;

  const downloadTemplate = () => {
    const name = defaultAccount?.name ?? accounts[0]?.name ?? "BDO";
    const ws = XLSX.utils.aoa_to_sheet([
      CASH_TEMPLATE_HEADERS,
      ["2026-11-20", name, "Out", 1250.5, "Utilities", "Meralco", "OR-12345", "", ""],
      ["2026-11-21", name, "In", 15000, "", "Customer deposit", "", "", ""],
    ]);
    ws["!cols"] = [{ wch: 12 }, { wch: 16 }, { wch: 8 }, { wch: 12 }, { wch: 16 }, { wch: 22 }, { wch: 14 }, { wch: 22 }, { wch: 9 }];
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "Transactions");
    XLSX.writeFile(wb, "bank_transactions_template.xlsx");
  };

  const onFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setFileName(file.name);
    const reader = new FileReader();
    reader.onload = (evt) => {
      try {
        const wb = XLSX.read(evt.target?.result, { type: "array", cellDates: false });
        const sheet = XLSX.utils.sheet_to_json<any[]>(wb.Sheets[wb.SheetNames[0]], { header: 1, defval: "", raw: true, blankrows: false });
        const existing = new Map<string, number>();
        for (const t of txns) {
          const k = cashKey(t.account_id, t.txn_date, t.direction, Number(t.amount), t.reference || "");
          existing.set(k, (existing.get(k) ?? 0) + 1);
        }
        const parsed = parseCashSheet(
          sheet,
          accounts.map((a) => ({ id: a.id, name: a.name, foreign: isForeign(a) })),
          existing,
          defaultAccountId,
        );
        if (!parsed) { toast.error("Could not find a Date column and an Amount (or Inflow / Outflow) column"); return; }
        if (parsed.length === 0) { toast.error("No rows found"); return; }
        setRows(parsed);
      } catch (err) {
        console.error(err);
        toast.error("Could not read the file");
      }
    };
    reader.readAsArrayBuffer(file);
  };

  const errors = rows.filter((r) => !r.valid && !r.duplicate);
  const ready = rows.filter((r) => r.valid);
  const dupes = rows.filter((r) => r.duplicate);
  const totalIn = ready.filter((r) => r.direction === "in").reduce((s, r) => s + r.amount, 0);
  const totalOut = ready.filter((r) => r.direction === "out").reduce((s, r) => s + r.amount, 0);
  const groups = [
    { key: "error", label: `Can't be uploaded (${errors.length})`, tone: "bg-destructive/10 text-destructive", rows: errors },
    { key: "ready", label: `To upload (${ready.length})`, tone: "bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-400", rows: ready },
    { key: "dupe", label: `Already in the ledger (${dupes.length})`, tone: "bg-muted text-muted-foreground", rows: dupes },
  ].filter((g) => g.rows.length);

  const upload = async () => {
    if (lock.current || ready.length === 0) return;
    lock.current = true;
    setUploading(true);
    try {
      const created = await bulkCreateCashTransactions(ready.map((r) => ({
        account_id: r.account_id!,
        txn_date: r.txn_date!,
        direction: r.direction!,
        amount: r.amount,
        fx_rate: r.fx_rate,
        category: r.category,
        payee: r.payee,
        reference: r.reference,
        notes: r.notes,
      })));
      toast.success(`${created.length} transaction${created.length === 1 ? "" : "s"} added${dupes.length ? `, ${dupes.length} skipped (already in the ledger)` : ""}`);
      reset();
      onOpenChange(false);
      onDone();
    } catch (e: any) {
      toast.error(`Nothing was added: ${e?.message || e}`);
    } finally {
      lock.current = false;
      setUploading(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(o) => { if (uploading) return; if (!o) reset(); onOpenChange(o); }}>
      <DialogContent className="sm:max-w-5xl max-h-[85vh] flex flex-col">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2"><Upload className="h-5 w-5" /> Upload transactions</DialogTitle>
        </DialogHeader>

        {rows.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-4 py-10">
            <div className="max-w-lg space-y-1 text-center">
              <p className="text-sm font-medium">Upload an Excel or CSV file</p>
              <p className="text-xs text-muted-foreground">
                Columns: <strong>Date</strong>, <strong>Account</strong>, <strong>In/Out</strong>, <strong>Amount</strong>, Category, Payee, Reference, Notes, FX Rate.
              </p>
              <p className="text-[11px] text-muted-foreground">
                A bank statement with separate Deposit and Withdrawal (or Credit and Debit) columns works too.
                Account must match an account's name{defaultAccount ? <>; rows without one go to <strong>{defaultAccount.name}</strong></> : ""}.
                Lines already in the ledger (same account, date, amount and reference) are left out.
              </p>
            </div>
            <div className="flex gap-2">
              <Button variant="outline" onClick={downloadTemplate}><FileSpreadsheet className="mr-1 h-4 w-4" /> Download template</Button>
              <Button onClick={() => fileRef.current?.click()}>Select file</Button>
            </div>
            <input ref={fileRef} type="file" accept=".xlsx,.xls,.csv" onChange={onFile} className="hidden" />
          </div>
        ) : (
          <div className="flex flex-col gap-3 overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="text-muted-foreground">{fileName} — {rows.length} rows</span>
              <div className="flex flex-wrap gap-3">
                {ready.length > 0 && (
                  <span className="flex items-center gap-1 text-emerald-600">
                    <Check className="h-3 w-3" />{ready.length} ready · in {peso(totalIn)} · out {peso(totalOut)}
                  </span>
                )}
                {dupes.length > 0 && <span className="text-muted-foreground">{dupes.length} already in the ledger</span>}
                {errors.length > 0 && <span className="flex items-center gap-1 text-destructive"><AlertCircle className="h-3 w-3" />{errors.length} with problems</span>}
              </div>
            </div>
            <div className="max-h-[55vh] overflow-auto rounded-lg border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-12 text-xs">Row</TableHead>
                    <TableHead className="text-xs">Date</TableHead>
                    <TableHead className="text-xs">Account</TableHead>
                    <TableHead className="text-xs text-right">In</TableHead>
                    <TableHead className="text-xs text-right">Out</TableHead>
                    <TableHead className="text-xs">Payee / Category</TableHead>
                    <TableHead className="text-xs">Reference</TableHead>
                    <TableHead className="text-xs">Status</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {groups.map((g) => (
                    <Fragment key={g.key}>
                      <TableRow className="hover:bg-transparent">
                        <TableCell colSpan={8} className={`py-1.5 text-[11px] font-semibold uppercase tracking-wide ${g.tone}`}>{g.label}</TableCell>
                      </TableRow>
                      {g.rows.map((r) => (
                        <TableRow key={r.line} className={r.duplicate ? "text-muted-foreground" : r.valid ? "" : "bg-destructive/5"}>
                          <TableCell className="text-xs tabular-nums text-muted-foreground">{r.line}</TableCell>
                          <TableCell className="text-xs tabular-nums">{r.txn_date || "—"}</TableCell>
                          <TableCell className="text-xs">{r.account_label || "—"}</TableCell>
                          <TableCell className="text-right text-sm tabular-nums text-emerald-600">{r.direction === "in" && r.amount ? peso(r.amount) : ""}</TableCell>
                          <TableCell className="text-right text-sm tabular-nums text-red-600">{r.direction === "out" && r.amount ? peso(r.amount) : ""}</TableCell>
                          <TableCell className="text-sm">
                            {r.payee || "—"}
                            {r.category && <span className="block text-[11px] text-muted-foreground">{r.category}</span>}
                          </TableCell>
                          <TableCell className="text-xs">{r.reference || "—"}</TableCell>
                          <TableCell className="text-xs">
                            {r.valid ? <span className="text-emerald-600">✓</span> : <span className={r.duplicate ? "" : "text-destructive"}>{r.error}</span>}
                          </TableCell>
                        </TableRow>
                      ))}
                    </Fragment>
                  ))}
                </TableBody>
              </Table>
            </div>
            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={reset} disabled={uploading}>Clear</Button>
              <Button onClick={upload} disabled={uploading || ready.length === 0}>
                {uploading ? "Uploading…" : `Add ${ready.length} transaction${ready.length === 1 ? "" : "s"}`}
              </Button>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
