/**
 * Quick Add: record a bank or cash entry in a few taps, made for the phone.
 * A pop-up opened from the + in the top bar, so it is one tap away on every
 * page rather than a page of its own.
 *
 * Opens straight to the amount. Payees typed often come back as one-tap
 * buttons that fill in the account, In/Out, category and payee; ones you
 * star are kept on this device even if used rarely. The account last used
 * stays picked, and the date is today unless changed. The second tab buys
 * RMB in one step (see FxCashIn).
 */
import { useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { format, subDays } from "date-fns";
import { toast } from "sonner";
import { Star, X, ChevronDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { CategorySelect } from "@/components/CategorySelect";
import { DateField } from "@/components/DateField";
import { FxCashInForm } from "@/components/FxCashIn";
import { createCashTransaction, getCashAccounts, getRecentCashEntries } from "@/lib/api";
import { isForeign } from "@/lib/fx";
import { peso } from "@/lib/currency";
import { cn } from "@/lib/utils";
import {
  frequentShortcuts, loadShortcuts, saveShortcut, removeShortcut, sameShortcut, type Shortcut,
} from "@/lib/quick-add";

const today = () => format(new Date(), "yyyy-MM-dd");
const LAST_ACCOUNT = "itshoppe.quick-add.account";

export function QuickAddDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md max-h-[92dvh] overflow-y-auto p-4 sm:p-6">
        <DialogHeader><DialogTitle className="text-lg">Quick Add</DialogTitle></DialogHeader>
        <QuickAdd />
      </DialogContent>
    </Dialog>
  );
}

function QuickAdd() {
  const queryClient = useQueryClient();
  const { data: allAccounts = [] } = useQuery({ queryKey: ["cash-accounts"], queryFn: getCashAccounts });
  const accounts = useMemo(() => allAccounts.filter((a) => a.is_active), [allAccounts]);
  const accountById = useMemo(() => Object.fromEntries(accounts.map((a) => [a.id, a])), [accounts]);

  const since = useMemo(() => format(subDays(new Date(), 120), "yyyy-MM-dd"), []);
  const { data: recent = [] } = useQuery({ queryKey: ["quick-add-recent", since], queryFn: () => getRecentCashEntries(since) });

  const [saved, setSaved] = useState<Shortcut[]>(loadShortcuts);
  const [editingShortcuts, setEditingShortcuts] = useState(false);
  const frequent = useMemo(
    () => frequentShortcuts(recent.filter((t) => accountById[t.account_id]))
      .filter((f) => !saved.some((s) => sameShortcut(s, f))),
    [recent, accountById, saved],
  );
  const payeeOptions = useMemo(
    () => [...new Set(recent.filter((t) => !t.transfer_group_id && !t.source_invoice_id).map((t) => (t.payee || "").trim()).filter(Boolean))].slice(0, 200),
    [recent],
  );

  const [accountId, setAccountId] = useState(() => localStorage.getItem(LAST_ACCOUNT) || "");
  const account = accountById[accountId] ?? accounts.find((a) => a.account_type === "bank") ?? accounts[0];
  const [direction, setDirection] = useState<"in" | "out">("out");
  const [amount, setAmount] = useState("");
  const [payee, setPayee] = useState("");
  const [category, setCategory] = useState("");
  const [date, setDate] = useState(today);
  const [reference, setReference] = useState("");
  const [notes, setNotes] = useState("");
  const [fxRate, setFxRate] = useState("");
  const [more, setMore] = useState(false);
  const amountRef = useRef<HTMLInputElement>(null);

  const needsRate = !!account && isForeign(account) && direction === "in";
  const current: Shortcut | null = account && payee.trim()
    ? { payee: payee.trim(), category: category.trim(), direction, account_id: account.id }
    : null;
  const isSaved = !!current && saved.some((s) => sameShortcut(s, current));

  const apply = (s: Shortcut) => {
    setAccountId(s.account_id);
    setDirection(s.direction);
    setPayee(s.payee);
    setCategory(s.category);
    setAmount(s.amount ? String(s.amount) : "");
    amountRef.current?.focus();
  };

  const reset = () => {
    setAmount(""); setPayee(""); setCategory(""); setReference(""); setNotes(""); setFxRate("");
    setDate(today()); setDirection("out"); setMore(false);
    amountRef.current?.focus();
  };

  const createMut = useMutation({
    mutationFn: createCashTransaction,
    onSuccess: (t) => {
      localStorage.setItem(LAST_ACCOUNT, t.account_id);
      toast.success(`${t.direction === "out" ? "Out" : "In"} ${peso(t.amount)} · ${accountById[t.account_id]?.name ?? ""}`);
      queryClient.invalidateQueries({ queryKey: ["cash-transactions"] });
      queryClient.invalidateQueries({ queryKey: ["cash-accounts"] });
      queryClient.invalidateQueries({ queryKey: ["quick-add-recent"] });
      reset();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const submit = () => {
    if (!account) { toast.error("Add a bank or cash account first"); return; }
    const amt = Number(amount.replace(/,/g, ""));
    if (!(amt > 0)) { toast.error("Enter the amount"); amountRef.current?.focus(); return; }
    const rate = Number(fxRate);
    if (needsRate && !(rate > 0)) { toast.error(`Enter the ₱ rate per 1 ${account.currency}`); setMore(true); return; }
    createMut.mutate({
      account_id: account.id, txn_date: date, direction, amount: amt,
      fx_rate: needsRate ? rate : null,
      category: category.trim(), payee: payee.trim(), reference: reference.trim(), notes,
    });
  };

  const todays = recent.filter((t) => t.created_at.slice(0, 10) === today() || t.txn_date === today()).slice(0, 15);
  const multi = accounts.length > 1;

  const chip = (s: Shortcut & { uses?: number }, isStarred: boolean) => {
    const active = current && sameShortcut(current, s);
    return (
      <div key={`${isStarred}-${s.account_id}-${s.direction}-${s.payee}-${s.category}`} className="relative">
        <button
          type="button"
          onClick={() => apply(s)}
          className={cn(
            "rounded-full border px-3 py-1.5 text-xs text-left leading-tight",
            active ? "border-primary bg-primary/10" : "bg-background hover:bg-muted",
          )}
        >
          {isStarred && <Star className="inline h-3 w-3 mr-1 -mt-0.5 fill-amber-400 text-amber-400" />}
          <span className="font-medium">{s.payee}</span>
          <span className="text-muted-foreground">
            {s.direction === "in" ? " · in" : ""}{multi ? ` · ${accountById[s.account_id]?.name ?? "?"}` : ""}
            {s.amount ? ` · ${peso(s.amount)}` : ""}
          </span>
        </button>
        {isStarred && editingShortcuts && (
          <button
            type="button" aria-label={`Remove ${s.payee}`}
            onClick={() => setSaved((l) => removeShortcut(l, s))}
            className="absolute -top-1.5 -right-1.5 rounded-full bg-destructive text-destructive-foreground p-0.5"
          ><X className="h-3 w-3" /></button>
        )}
      </div>
    );
  };

  return (
    <div className="w-full space-y-4">
      <Tabs defaultValue="entry">
        <TabsList className="grid w-full grid-cols-2">
          <TabsTrigger value="entry">Expense / Income</TabsTrigger>
          <TabsTrigger value="fx">Buy RMB</TabsTrigger>
        </TabsList>

        <TabsContent value="entry" className="space-y-4 pt-2">
          {(saved.length > 0 || frequent.length > 0) && (
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <Label className="text-xs text-muted-foreground">Tap to fill in</Label>
                {saved.length > 0 && (
                  <button type="button" className="text-xs text-muted-foreground underline" onClick={() => setEditingShortcuts((v) => !v)}>
                    {editingShortcuts ? "Done" : "Edit starred"}
                  </button>
                )}
              </div>
              <div className="flex flex-wrap gap-2">
                {saved.filter((s) => accountById[s.account_id]).map((s) => chip(s, true))}
                {frequent.map((s) => chip(s, false))}
              </div>
            </div>
          )}

          <div className="grid grid-cols-2 gap-2">
            {(["out", "in"] as const).map((d) => (
              <Button
                key={d} type="button" variant={direction === d ? "default" : "outline"}
                className={cn("h-10", direction === d && (d === "out" ? "bg-red-600 hover:bg-red-600/90" : "bg-emerald-600 hover:bg-emerald-600/90"))}
                onClick={() => setDirection(d)}
              >{d === "out" ? "Money out" : "Money in"}</Button>
            ))}
          </div>

          <Input
            ref={amountRef} autoFocus inputMode="decimal" placeholder={account && isForeign(account) ? `${account.currency} 0.00` : "₱ 0.00"}
            value={amount} onChange={(e) => setAmount(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") submit(); }}
            className="h-14 text-3xl font-semibold tabular-nums text-center"
          />

          <div className="flex flex-wrap gap-2">
            {accounts.map((a) => (
              <button
                key={a.id} type="button" onClick={() => setAccountId(a.id)}
                className={cn("rounded-lg border px-3 py-2 text-sm", account?.id === a.id ? "border-primary bg-primary/10 font-medium" : "bg-background")}
              >{a.name}{isForeign(a) ? ` (${a.currency})` : ""}</button>
            ))}
          </div>

          <div className="space-y-1.5">
            <Label className="text-xs font-medium">{direction === "out" ? "Paid to" : "From"}</Label>
            <Input list="quick-add-payees" value={payee} onChange={(e) => setPayee(e.target.value)} className="h-10" placeholder="e.g. Ace Hardware" />
            <datalist id="quick-add-payees">{payeeOptions.map((p) => <option key={p} value={p} />)}</datalist>
          </div>
          <div className="space-y-1.5">
            <Label className="text-xs font-medium">Category</Label>
            <CategorySelect expensesOnly placeholder="No category" value={category} onChange={setCategory} />
          </div>

          {needsRate && (
            <div className="space-y-1.5">
              <Label className="text-xs font-medium">₱ per 1 {account?.currency} *</Label>
              <Input inputMode="decimal" value={fxRate} onChange={(e) => setFxRate(e.target.value)} className="h-10" placeholder="e.g. 9.6" />
            </div>
          )}

          <button type="button" onClick={() => setMore((v) => !v)} className="flex items-center gap-1 text-xs text-muted-foreground">
            <ChevronDown className={cn("h-3.5 w-3.5 transition-transform", more && "rotate-180")} />
            {date === today() ? "Today" : date}{reference ? ` · ${reference}` : ""} · date, reference, notes
          </button>
          {more && (
            <div className="grid gap-3 rounded-lg border p-3">
              <div className="space-y-1.5">
                <Label className="text-xs font-medium">Date</Label>
                <DateField value={date} onChange={(v) => setDate(v || today())} clearable={false} />
              </div>
              <div className="space-y-1.5">
                <Label className="text-xs font-medium">Reference</Label>
                <Input value={reference} onChange={(e) => setReference(e.target.value)} className="h-9" placeholder="OR / slip no." />
              </div>
              <div className="space-y-1.5">
                <Label className="text-xs font-medium">Notes</Label>
                <Input value={notes} onChange={(e) => setNotes(e.target.value)} className="h-9" />
              </div>
            </div>
          )}

          <div className="flex gap-2">
            <Button onClick={submit} disabled={createMut.isPending} className="h-12 flex-1 text-base">
              {createMut.isPending ? "Saving…" : "Save"}
            </Button>
            <Button
              type="button" variant="outline" className="h-12 px-3" disabled={!current}
              title={isSaved ? "Remove from starred" : "Star: keep as a one-tap button"}
              onClick={() => {
                if (!current) return;
                if (isSaved) { setSaved((l) => removeShortcut(l, current)); return; }
                setSaved((l) => saveShortcut(l, current));
                toast.success(`Starred "${current.payee}"`);
              }}
            >
              <Star className={cn("h-5 w-5", isSaved && "fill-amber-400 text-amber-400")} />
            </Button>
          </div>

          {todays.length > 0 && (
            <div className="space-y-1 pt-2">
              <Label className="text-xs text-muted-foreground">Today</Label>
              <div className="divide-y rounded-lg border text-sm">
                {todays.map((t) => (
                  <div key={t.id} className="flex items-center justify-between px-3 py-2">
                    <div className="min-w-0">
                      <div className="truncate">{t.payee || t.category || "—"}</div>
                      <div className="text-[11px] text-muted-foreground">{accountById[t.account_id]?.name ?? ""}{t.category && t.payee ? ` · ${t.category}` : ""}</div>
                    </div>
                    <div className={cn("tabular-nums font-medium shrink-0", t.direction === "out" ? "text-red-600" : "text-emerald-600")}>
                      {t.direction === "out" ? "−" : "+"}
                      {isForeign(accountById[t.account_id] ?? { currency: "PHP" })
                        ? `${accountById[t.account_id]?.currency} ${Number(t.amount).toLocaleString()}`
                        : peso(t.amount)}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </TabsContent>

        <TabsContent value="fx" className="pt-2">
          <FxCashInForm accounts={allAccounts} />
        </TabsContent>
      </Tabs>
    </div>
  );
}
