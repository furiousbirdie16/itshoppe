/**
 * Quick Add: record a bank or cash entry in a few taps, made for the phone.
 * A pop-up opened from the + in the top bar, so it is one tap away on every
 * page rather than a page of its own.
 *
 * Opens straight to the amount. Payees typed often come back as one-tap
 * buttons that fill in the account, In/Out, category and payee; ones you
 * star are kept on this device even if used rarely. The account last used
 * stays picked, and the date is today unless changed. The second tab buys
 * RMB in one step (see FxCashIn). Once an entry is saved the pop-up closes.
 */
import { useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { format, subDays } from "date-fns";
import { toast } from "sonner";
import { Star, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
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

type Mode = "entry" | "fx";

export function QuickAddDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const [mode, setMode] = useState<Mode>("entry");
  const close = () => onOpenChange(false);
  return (
    <Dialog open={open} onOpenChange={(o) => { onOpenChange(o); if (!o) setMode("entry"); }}>
      <DialogContent className="sm:max-w-md max-h-[92dvh] overflow-y-auto overflow-x-hidden gap-0 p-0">
        <div className="sticky top-0 z-10 border-b bg-background px-5 pt-4">
          <DialogTitle className="text-base font-semibold">Quick add</DialogTitle>
          <DialogDescription className="sr-only">Record a bank or cash entry</DialogDescription>
          <nav className="-mb-px mt-3 flex gap-5 text-sm">
            {([["entry", "Expense / income"], ["fx", "Buy RMB"]] as const).map(([m, label]) => (
              <button
                key={m} type="button" onClick={() => setMode(m)}
                className={cn(
                  "border-b-2 pb-2.5 transition-colors",
                  mode === m ? "border-foreground font-medium text-foreground" : "border-transparent text-muted-foreground hover:text-foreground",
                )}
              >{label}</button>
            ))}
          </nav>
        </div>
        <div className="min-w-0 px-5 pb-5 pt-4">
          {mode === "entry" ? <QuickAdd onDone={close} /> : <FxTab onDone={close} />}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function FxTab({ onDone }: { onDone: () => void }) {
  const { data: accounts = [] } = useQuery({ queryKey: ["cash-accounts"], queryFn: getCashAccounts });
  return <FxCashInForm accounts={accounts} onDone={onDone} />;
}

function QuickAdd({ onDone }: { onDone: () => void }) {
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

  const createMut = useMutation({
    mutationFn: createCashTransaction,
    onSuccess: (t) => {
      localStorage.setItem(LAST_ACCOUNT, t.account_id);
      toast.success(`${t.direction === "out" ? "Out" : "In"} ${peso(t.amount)} · ${accountById[t.account_id]?.name ?? ""}`);
      queryClient.invalidateQueries({ queryKey: ["cash-transactions"] });
      queryClient.invalidateQueries({ queryKey: ["cash-accounts"] });
      queryClient.invalidateQueries({ queryKey: ["quick-add-recent"] });
      onDone();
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

  const todays = recent.filter((t) => t.created_at.slice(0, 10) === today() || t.txn_date === today()).slice(0, 8);
  const multi = accounts.length > 1;
  const foreignAcct = !!account && isForeign(account);
  const shortcuts = [
    ...saved.filter((s) => accountById[s.account_id]).map((s) => ({ s, starred: true })),
    ...frequent.map((s) => ({ s, starred: false })),
  ];

  const shortcut = ({ s, starred }: { s: Shortcut & { uses?: number }; starred: boolean }) => {
    const active = current && sameShortcut(current, s);
    const meta = [s.direction === "in" ? "in" : "", multi ? accountById[s.account_id]?.name ?? "?" : "", s.amount ? peso(s.amount) : ""]
      .filter(Boolean).join(" · ");
    return (
      <div key={`${starred}-${s.account_id}-${s.direction}-${s.payee}-${s.category}`} className="relative shrink-0">
        <button
          type="button"
          onClick={() => apply(s)}
          className={cn(
            "flex h-full flex-col items-start rounded-md border px-2.5 py-1.5 text-left text-[13px] leading-tight transition-colors",
            active ? "border-foreground/60 bg-muted" : "hover:bg-muted/60",
          )}
        >
          <span className="flex items-center gap-1 font-medium">
            {starred && <Star className="h-3 w-3 fill-amber-400 text-amber-400" />}
            {s.payee}
          </span>
          {meta && <span className="mt-0.5 text-[11px] text-muted-foreground">{meta}</span>}
        </button>
        {starred && editingShortcuts && (
          <button
            type="button" aria-label={`Remove ${s.payee}`}
            onClick={() => setSaved((l) => removeShortcut(l, s))}
            className="absolute -right-1.5 -top-1.5 rounded-full border bg-background p-0.5 text-muted-foreground hover:text-destructive"
          ><X className="h-3 w-3" /></button>
        )}
      </div>
    );
  };

  const sectionLabel = "text-xs text-muted-foreground";

  return (
    <div className="space-y-5">
      {/* In / out, and the amount */}
      <div>
        <div className="inline-flex rounded-md bg-muted p-0.5 text-sm">
          {(["out", "in"] as const).map((d) => (
            <button
              key={d} type="button" onClick={() => setDirection(d)}
              className={cn(
                "rounded px-3.5 py-1 transition-colors",
                direction === d ? "bg-background font-medium shadow-sm" : "text-muted-foreground hover:text-foreground",
                direction === d && (d === "out" ? "text-red-600" : "text-emerald-700"),
              )}
            >{d === "out" ? "Money out" : "Money in"}</button>
          ))}
        </div>

        <label className="mt-3 flex items-baseline gap-2 border-b pb-1 focus-within:border-foreground">
          <span className={cn("shrink-0 whitespace-nowrap text-2xl font-medium", direction === "out" ? "text-red-600" : "text-emerald-700")}>
            {direction === "out" ? "−" : "+"}{foreignAcct ? "" : "₱"}
          </span>
          {foreignAcct && <span className="shrink-0 text-sm font-medium text-muted-foreground">{account.currency}</span>}
          <input
            ref={amountRef} autoFocus inputMode="decimal" placeholder="0.00" aria-label="Amount"
            value={amount} onChange={(e) => setAmount(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") submit(); }}
            className="min-w-0 flex-1 bg-transparent !text-4xl font-semibold tabular-nums tracking-tight outline-none placeholder:text-muted-foreground/40"
          />
        </label>
      </div>

      {/* Which account */}
      {accounts.length > 0 && (
        <div className="space-y-1.5">
          <div className={sectionLabel}>{direction === "out" ? "Paid from" : "Into"}</div>
          <div className="flex flex-wrap gap-1.5">
            {accounts.map((a) => (
              <button
                key={a.id} type="button" onClick={() => setAccountId(a.id)}
                className={cn(
                  "rounded-md border px-3 py-1.5 text-sm transition-colors",
                  account?.id === a.id ? "border-foreground bg-foreground text-background" : "text-muted-foreground hover:bg-muted hover:text-foreground",
                )}
              >{a.name}{isForeign(a) ? ` · ${a.currency}` : ""}</button>
            ))}
          </div>
        </div>
      )}

      {/* Payees used before, one tap to fill in */}
      {shortcuts.length > 0 && (
        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <div className={sectionLabel}>Recent</div>
            {saved.length > 0 && (
              <button type="button" className="text-xs text-muted-foreground hover:text-foreground" onClick={() => setEditingShortcuts((v) => !v)}>
                {editingShortcuts ? "Done" : "Edit starred"}
              </button>
            )}
          </div>
          <div className="-mx-5 flex gap-1.5 overflow-x-auto px-5 pb-1 pt-1.5 [scrollbar-width:none]">
            {shortcuts.map(shortcut)}
          </div>
        </div>
      )}

      {/* Details */}
      <div className="divide-y rounded-md border">
        <div className="flex items-center gap-3 px-3">
          <span className="w-20 shrink-0 text-sm text-muted-foreground">{direction === "out" ? "For" : "From"}</span>
          <input
            list="quick-add-payees" value={payee} onChange={(e) => setPayee(e.target.value)} placeholder={direction === "out" ? "e.g. Shop rent, packaging" : "e.g. Shopee payout"}
            className="h-11 min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground/50"
          />
          <datalist id="quick-add-payees">{payeeOptions.map((p) => <option key={p} value={p} />)}</datalist>
          <button
            type="button" disabled={!current}
            title={isSaved ? "Unstar" : "Star: keep as a one-tap button"}
            aria-label={isSaved ? "Unstar" : "Star"}
            onClick={() => {
              if (!current) return;
              if (isSaved) { setSaved((l) => removeShortcut(l, current)); return; }
              setSaved((l) => saveShortcut(l, current));
              toast.success(`Starred "${current.payee}"`);
            }}
            className="-mr-1 p-1 text-muted-foreground hover:text-foreground disabled:opacity-30"
          >
            <Star className={cn("h-4 w-4", isSaved && "fill-amber-400 text-amber-400")} />
          </button>
        </div>
        <div className="flex items-center gap-3 px-3 py-1">
          <span className="w-20 shrink-0 text-sm text-muted-foreground">Category</span>
          <CategorySelect
            expensesOnly placeholder="None" value={category} onChange={setCategory}
            className="h-9 flex-1 justify-between border-0 bg-transparent px-0 font-normal shadow-none hover:bg-transparent"
          />
        </div>
        {needsRate && (
          <div className="flex items-center gap-3 px-3">
            <span className="w-20 shrink-0 text-sm text-muted-foreground">Rate</span>
            <input
              inputMode="decimal" value={fxRate} onChange={(e) => setFxRate(e.target.value)} placeholder={`₱ per 1 ${account?.currency}, e.g. 9.6`}
              className="h-11 min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground/50"
            />
          </div>
        )}
        {more ? (
          <>
            <div className="flex items-center gap-3 px-3 py-1.5">
              <span className="w-20 shrink-0 text-sm text-muted-foreground">Date</span>
              <div className="flex-1"><DateField value={date} onChange={(v) => setDate(v || today())} clearable={false} /></div>
            </div>
            <div className="flex items-center gap-3 px-3">
              <span className="w-20 shrink-0 text-sm text-muted-foreground">Reference</span>
              <input
                value={reference} onChange={(e) => setReference(e.target.value)} placeholder="OR / slip no."
                className="h-11 min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground/50"
              />
            </div>
            <div className="flex items-center gap-3 px-3">
              <span className="w-20 shrink-0 text-sm text-muted-foreground">Notes</span>
              <input
                value={notes} onChange={(e) => setNotes(e.target.value)}
                className="h-11 min-w-0 flex-1 bg-transparent text-sm outline-none"
              />
            </div>
          </>
        ) : (
          <button
            type="button" onClick={() => setMore(true)}
            className="flex w-full items-center gap-3 px-3 py-2.5 text-left text-sm hover:bg-muted/40"
          >
            <span className="w-20 shrink-0 text-muted-foreground">Date</span>
            <span className="flex-1">{date === today() ? "Today" : date}</span>
            <span className="text-xs text-muted-foreground">+ reference, notes</span>
          </button>
        )}
      </div>

      <Button onClick={submit} disabled={createMut.isPending} className="h-11 w-full text-[15px]">
        {createMut.isPending ? "Saving…" : "Save"}
      </Button>

      {todays.length > 0 && (
        <div className="space-y-1">
          <div className={sectionLabel}>Today so far</div>
          <div className="text-sm">
            {todays.map((t) => (
              <div key={t.id} className="flex items-baseline justify-between gap-3 border-b border-dashed py-1.5 last:border-0">
                <div className="min-w-0 truncate">
                  {t.payee || t.category || "—"}
                  <span className="text-xs text-muted-foreground"> · {accountById[t.account_id]?.name ?? ""}</span>
                </div>
                <div className={cn("shrink-0 tabular-nums", t.direction === "out" ? "text-red-600" : "text-emerald-700")}>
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
    </div>
  );
}
