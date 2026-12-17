import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Send } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { docNo } from "@/lib/doc-number";
import { everonLinkConfigured, sendPoToEveron, type EveronPoFields } from "@/lib/everon-po-link";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const db = supabase as any;

type Po = EveronPoFields & { id: string; po_number: string; currency?: string | null; exchange_rate?: number | null };

interface Props {
  po: Po | null;
  onOpenChange: (open: boolean) => void;
}

const symbolFor = (currency?: string | null) => (currency === "RMB" ? "¥" : currency === "USD" ? "$" : "");

/**
 * Pick which lines of an overseas PO go to Everon, and send or update it.
 * Every line starts ticked except those left out last time.
 */
export function EveronSendDialog({ po, onOpenChange }: Props) {
  const queryClient = useQueryClient();
  const open = !!po;

  const { data: lines = [], isLoading } = useQuery({
    queryKey: ["overseas_po_items_for_everon", po?.id],
    enabled: open,
    queryFn: async () => {
      const { data, error } = await db
        .from("overseas_purchase_order_items")
        .select("id, item_name, quantity, unit_cost, items(name, sku)")
        .eq("po_id", po!.id)
        .order("created_at")
        .order("id");
      if (error) throw error;
      return (data ?? []) as { id: string; item_name: string | null; quantity: number; unit_cost: number; items: { name: string; sku: string | null } | null }[];
    },
  });

  const [included, setIncluded] = useState<Set<string>>(new Set());
  useEffect(() => {
    const skip = new Set(po?.everon_excluded_line_ids ?? []);
    setIncluded(new Set(lines.filter((l) => !skip.has(l.id)).map((l) => l.id)));
  }, [lines, po?.everon_excluded_line_ids]);

  const sent = !!po?.everon_po_number;
  const received = po?.everon_status === "received";
  const sym = symbolFor(po?.currency);

  const sendMut = useMutation({
    mutationFn: () => sendPoToEveron(po!.id, lines.filter((l) => !included.has(l.id)).map((l) => l.id)),
    onSuccess: (res) => {
      queryClient.invalidateQueries({ queryKey: ["overseas_pos"] });
      toast.success(sent ? `Updated ${res.po_number} in Everon` : `Sent to Everon as ${res.po_number}`);
      onOpenChange(false);
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const allTicked = lines.length > 0 && lines.every((l) => included.has(l.id));

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>
            {sent ? "Update in Everon" : "Send to Everon"} · {po ? docNo(po.po_number) : ""}
          </DialogTitle>
        </DialogHeader>

        <div className="space-y-3 text-sm">
          <p className="text-muted-foreground">
            {sent ? (
              <>
                In Everon as <span className="font-medium text-foreground">{po?.everon_po_number}</span>.{" "}
                {received
                  ? "Everon has received it, so only the costs update: the rate and any cargo entered since. Quantities and lines stay as they are."
                  : "Sending again updates that PO with what is saved here now."}
              </>
            ) : (
              <>Everon gets a PO from IT Shoppe with the {po?.currency || "foreign"} cost of each line, the rate, and cargo per unit once it has been applied. Everon works out the pesos.</>
            )}
          </p>

          {!everonLinkConfigured && (
            <p className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs">
              The Everon link isn't set up on this site yet, so sending won't work until it is.
            </p>
          )}

          <div className="max-h-[50vh] overflow-y-auto rounded-md border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="w-10">
                    <Checkbox
                      checked={allTicked}
                      disabled={received}
                      onCheckedChange={() => setIncluded(allTicked ? new Set() : new Set(lines.map((l) => l.id)))}
                      aria-label="Tick all lines"
                    />
                  </TableHead>
                  <TableHead className="text-xs">Item</TableHead>
                  <TableHead className="text-xs text-right">Qty</TableHead>
                  <TableHead className="text-xs text-right">Unit cost</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {isLoading ? (
                  <TableRow><TableCell colSpan={4} className="h-16 text-center text-muted-foreground">Loading lines…</TableCell></TableRow>
                ) : lines.length === 0 ? (
                  <TableRow><TableCell colSpan={4} className="h-16 text-center text-muted-foreground">This PO has no lines.</TableCell></TableRow>
                ) : lines.map((l) => (
                  <TableRow key={l.id}>
                    <TableCell>
                      <Checkbox
                        checked={included.has(l.id)}
                        disabled={received}
                        onCheckedChange={() => setIncluded((s) => {
                          const next = new Set(s);
                          if (next.has(l.id)) next.delete(l.id); else next.add(l.id);
                          return next;
                        })}
                        aria-label={`Send ${l.item_name || l.items?.name || "line"}`}
                      />
                    </TableCell>
                    <TableCell>
                      <div>{l.item_name || l.items?.name || "—"}</div>
                      {l.items?.sku && <div className="text-xs text-muted-foreground">{l.items.sku}</div>}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">{Number(l.quantity)}</TableCell>
                    <TableCell className="text-right tabular-nums">
                      {sym}{Number(l.unit_cost).toLocaleString("en", { minimumFractionDigits: 2, maximumFractionDigits: 4 })}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
          <p className="text-xs text-muted-foreground">
            {included.size} of {lines.length} line{lines.length === 1 ? "" : "s"} ticked · Rate {Number(po?.exchange_rate || 0).toLocaleString("en", { maximumFractionDigits: 4 })} · Items Everon doesn't have arrive unlinked, to link there.
          </p>
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button
            onClick={() => sendMut.mutate()}
            disabled={sendMut.isPending || isLoading || included.size === 0 || !everonLinkConfigured}
          >
            <Send className="mr-1.5 h-3.5 w-3.5" />
            {sendMut.isPending ? "Sending…" : sent ? "Update in Everon" : "Send to Everon"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
