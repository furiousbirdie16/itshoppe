/**
 * Buying foreign currency (RMB into Alipay) in one step.
 *
 * Type the rate and how much was bought; the pesos are worked out. Paid from
 * more than one bank, each bank is a line, and each line is recorded as its
 * own transfer at the same rate, so every bank shows exactly what left it and
 * the foreign account's average rate stays right.
 */
import { useMemo, useState } from "react";
import { format } from "date-fns";
import { toast } from "sonner";
import { Plus, X } from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { DateField } from "@/components/DateField";
import { createCashTransfer } from "@/lib/api";
import { isForeign } from "@/lib/fx";
import { peso } from "@/lib/currency";
import { phpFor, splitCashIn } from "@/lib/quick-add";
import type { CashAccount } from "@/types/database";

const LAST_KEY = "itshoppe.fx-cash-in.last";
interface Last { rate?: string; to?: string; from?: string }
const loadLast = (): Last => { try { return JSON.parse(localStorage.getItem(LAST_KEY) || "{}") || {}; } catch { return {}; } };

interface Row { account_id: string; php: string; auto: boolean }

const num = (s: string) => Number(String(s).replace(/,/g, ""));
const fmt = (n: number) => (Math.round(n * 100) / 100).toLocaleString(undefined, { maximumFractionDigits: 2 });

export function FxCashInForm({ accounts, onDone }: { accounts: CashAccount[]; onDone?: () => void }) {
  const queryClient = useQueryClient();
  const active = accounts.filter((a) => a.is_active);
  const foreign = active.filter(isForeign);
  const sources = active.filter((a) => !isForeign(a));
  const last = useMemo(loadLast, []);

  const [to, setTo] = useState(() => foreign.find((a) => a.id === last.to)?.id ?? foreign[0]?.id ?? "");
  const [rate, setRate] = useState(last.rate ?? "");
  const [foreignAmt, setForeignAmt] = useState("");
  const [date, setDate] = useState(format(new Date(), "yyyy-MM-dd"));
  const [note, setNote] = useState("");
  const [rows, setRows] = useState<Row[]>(() => [{
    account_id: sources.find((a) => a.id === last.from)?.id ?? sources.find((a) => a.account_type === "bank")?.id ?? "",
    php: "", auto: true,
  }]);
  const [saving, setSaving] = useState(false);

  const toAccount = foreign.find((a) => a.id === to);
  const cur = toAccount?.currency || "RMB";
  const total = num(rate) > 0 && num(foreignAmt) > 0 ? phpFor(num(foreignAmt), num(rate)) : 0;
  // A line left on "auto" takes whatever the other lines have not covered.
  const typed = rows.reduce((s, r) => s + (r.auto ? 0 : num(r.php) || 0), 0);
  const autoShare = Math.max(0, Math.round((total - typed) * 100) / 100);
  const shown = rows.map((r) => (r.auto ? (total ? String(autoShare) : "") : r.php));
  const assigned = shown.reduce((s, v) => s + (num(v) || 0), 0);
  const remaining = Math.round((total - assigned) * 100) / 100;

  const setRow = (i: number, patch: Partial<Row>) => setRows((rs) => rs.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const addRow = () => setRows((rs) => [
    // The line that was filling the gap keeps the figure it shows now.
    ...rs.map((r, i) => (r.auto ? { ...r, php: shown[i], auto: false } : r)),
    {
      // The next bank not already listed; cash and the owner only once the banks run out.
      account_id: [...sources.filter((a) => a.account_type === "bank"), ...sources.filter((a) => a.account_type !== "bank")]
        .find((a) => !rs.some((r) => r.account_id === a.id))?.id ?? "",
      php: "", auto: true,
    },
  ]);
  const removeRow = (i: number) => setRows((rs) => {
    const next = rs.filter((_, j) => j !== i);
    return next.some((r) => r.auto) || !next.length ? next : next.map((r, j) => (j === next.length - 1 ? { ...r, auto: true } : r));
  });

  const save = async () => {
    if (!toAccount) { toast.error("Add a foreign-currency account (e.g. Alipay, currency RMB) first"); return; }
    let legs;
    try {
      legs = splitCashIn(num(foreignAmt), num(rate), rows.map((r, i) => ({ account_id: r.account_id, php: num(shown[i]) || 0 })));
    } catch (e) { toast.error((e as Error).message); return; }
    const notes = note.trim() || `${cur} cash-in ${fmt(num(foreignAmt))} @ ${rate}`;
    setSaving(true);
    let done = 0;
    try {
      for (const leg of legs) {
        await createCashTransfer({
          from_account_id: leg.account_id, to_account_id: toAccount.id,
          amount: leg.php, amount_to: leg.foreign, fx_rate: num(rate), txn_date: date, notes,
        });
        done += 1;
      }
      localStorage.setItem(LAST_KEY, JSON.stringify({ rate, to: toAccount.id, from: legs[0].account_id }));
      toast.success(`${cur} ${fmt(num(foreignAmt))} recorded into ${toAccount.name}`);
      setForeignAmt(""); setNote(""); setRows([{ account_id: legs[0].account_id, php: "", auto: true }]);
      onDone?.();
    } catch (e) {
      // Each bank is its own transfer: say plainly which ones went through.
      const name = (id: string) => sources.find((a) => a.id === id)?.name ?? "bank";
      toast.error(done
        ? `Saved from ${legs.slice(0, done).map((l) => name(l.account_id)).join(", ")} only. Not saved: ${legs.slice(done).map((l) => name(l.account_id)).join(", ")} — ${(e as Error).message}`
        : (e as Error).message, { duration: 10000 });
      if (done) setRows(rows.slice(done));
    } finally {
      setSaving(false);
      queryClient.invalidateQueries({ queryKey: ["cash-transactions"] });
      queryClient.invalidateQueries({ queryKey: ["cash-accounts"] });
      queryClient.invalidateQueries({ queryKey: ["quick-add-recent"] });
    }
  };

  if (!foreign.length) {
    return <p className="text-sm text-muted-foreground">No foreign-currency account yet. On the Bank page, add one (e.g. Alipay) with currency RMB.</p>;
  }

  return (
    <div className="grid gap-4">
      {foreign.length > 1 && (
        <div className="space-y-1.5">
          <Label className="text-xs font-medium">Into</Label>
          <Select value={to} onValueChange={setTo}>
            <SelectTrigger className="h-10"><SelectValue /></SelectTrigger>
            <SelectContent>{foreign.map((a) => <SelectItem key={a.id} value={a.id}>{a.name} ({a.currency})</SelectItem>)}</SelectContent>
          </Select>
        </div>
      )}
      <div className="grid grid-cols-2 gap-3">
        <div className="space-y-1.5">
          <Label className="text-xs font-medium">Rate (₱ per 1 {cur})</Label>
          <Input inputMode="decimal" value={rate} onChange={(e) => setRate(e.target.value)} className="h-11 text-lg" placeholder="9.6" />
        </div>
        <div className="space-y-1.5">
          <Label className="text-xs font-medium">{cur} bought{foreign.length === 1 ? ` into ${toAccount?.name}` : ""}</Label>
          <Input inputMode="decimal" value={foreignAmt} onChange={(e) => setForeignAmt(e.target.value)} className="h-11 text-lg" placeholder="10,000" autoFocus />
        </div>
      </div>
      <div className="rounded-lg bg-muted/50 px-3 py-2 text-sm flex justify-between">
        <span className="text-muted-foreground">Pesos paid</span>
        <span className="font-semibold tabular-nums">{total ? peso(total) : "—"}</span>
      </div>

      <div className="space-y-2">
        <Label className="text-xs font-medium">Paid from</Label>
        {rows.map((r, i) => (
          <div key={i} className="flex gap-2">
            <Select value={r.account_id} onValueChange={(v) => setRow(i, { account_id: v })}>
              <SelectTrigger className="h-10 flex-1"><SelectValue placeholder="Bank" /></SelectTrigger>
              <SelectContent>{sources.map((a) => <SelectItem key={a.id} value={a.id}>{a.name}</SelectItem>)}</SelectContent>
            </Select>
            <Input
              inputMode="decimal" value={shown[i]} placeholder="₱"
              onChange={(e) => setRow(i, { php: e.target.value, auto: false })}
              className={`h-10 w-32 tabular-nums ${r.auto ? "text-muted-foreground" : ""}`}
            />
            {rows.length > 1 && (
              <Button variant="ghost" size="icon" className="h-10 w-10 shrink-0" onClick={() => removeRow(i)} aria-label="Remove bank"><X className="h-4 w-4" /></Button>
            )}
          </div>
        ))}
        <div className="flex items-center justify-between">
          <Button variant="ghost" size="sm" className="h-8 px-2 text-xs" onClick={addRow}><Plus className="h-3.5 w-3.5 mr-1" /> Another bank</Button>
          {total > 0 && Math.abs(remaining) >= 0.01 && (
            <span className="text-xs text-destructive tabular-nums">{remaining > 0 ? `${peso(remaining)} not assigned` : `${peso(-remaining)} over`}</span>
          )}
        </div>
      </div>

      <div className="grid grid-cols-2 gap-3">
        <div className="space-y-1.5">
          <Label className="text-xs font-medium">Date</Label>
          <DateField value={date} onChange={(v) => setDate(v || format(new Date(), "yyyy-MM-dd"))} clearable={false} />
        </div>
        <div className="space-y-1.5">
          <Label className="text-xs font-medium">Note</Label>
          <Input value={note} onChange={(e) => setNote(e.target.value)} className="h-9" placeholder="optional" />
        </div>
      </div>

      <Button onClick={save} disabled={saving} className="h-11 text-base">
        {saving ? "Saving…" : `Record ${cur} cash-in`}
      </Button>
    </div>
  );
}

export function FxCashInDialog({ open, onOpenChange, accounts }: { open: boolean; onOpenChange: (o: boolean) => void; accounts: CashAccount[] }) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader><DialogTitle className="text-lg">Buy RMB / foreign currency</DialogTitle></DialogHeader>
        <FxCashInForm accounts={accounts} onDone={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  );
}
