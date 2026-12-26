/**
 * Sending an overseas PO to Everon.
 *
 * The browser only names the PO and the lines to leave out. Everon's
 * itshoppe-link function checks this site's sign-in, reads the PO from here
 * with the shared secret, and creates or updates the Everon PO, so the figures
 * that land in Everon are always the ones saved here.
 *
 * Everon's address and public key come from VITE_EVERON_URL and
 * VITE_EVERON_ANON_KEY. Neither is a secret: Everon's own site ships both.
 */
import { supabase } from "@/integrations/supabase/client";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const db = supabase as any;

const EVERON_URL = (import.meta.env.VITE_EVERON_URL as string | undefined)?.replace(/\/+$/, "");
const EVERON_ANON_KEY = import.meta.env.VITE_EVERON_ANON_KEY as string | undefined;

export const everonLinkConfigured = !!(EVERON_URL && EVERON_ANON_KEY);

/** What an overseas PO records about its Everon copy. */
export interface EveronPoFields {
  everon_po_id?: string | null;
  everon_po_number?: string | null;
  everon_status?: string | null;
  everon_sent_at?: string | null;
  everon_excluded_line_ids?: string[] | null;
}

/**
 * Whether a PO line's goods are Everon's. Settled once any of it is received;
 * until then what was ticked, else Everon's for lines of a PO that went to
 * Everon, except the ones left out of it.
 */
export function lineIsForEveron(
  po: EveronPoFields | null | undefined,
  line: { id: string; received_quantity?: number | null; for_everon?: boolean | null },
  ticked?: boolean,
): boolean {
  if (Number(line.received_quantity || 0) > 0) return !!line.for_everon;
  if (ticked !== undefined) return ticked;
  return !!line.for_everon || (!!po?.everon_po_number && !(po.everon_excluded_line_ids ?? []).includes(line.id));
}

export interface EveronPoResult {
  id: string;
  po_number: string;
  status: string;
}

export async function sendPoToEveron(poId: string, excludeLineIds: string[]): Promise<EveronPoResult> {
  if (!everonLinkConfigured) {
    throw new Error("The Everon link isn't set up on this site yet.");
  }
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) throw new Error("You're signed out. Sign in again and retry.");

  let res: Response;
  try {
    res = await fetch(`${EVERON_URL}/functions/v1/itshoppe-link`, {
      method: "POST",
      headers: {
        // Gets the request past Everon's gateway; who is asking is proven by
        // the IT Shoppe sign-in below.
        apikey: EVERON_ANON_KEY!,
        Authorization: `Bearer ${EVERON_ANON_KEY}`,
        "Content-Type": "application/json",
        "x-itshoppe-token": session.access_token,
      },
      body: JSON.stringify({ action: "import_po", po_id: poId, exclude_line_ids: excludeLineIds }),
    });
  } catch {
    throw new Error("Couldn't reach Everon. Check the connection and try again.");
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body?.error || !body?.po) {
    throw new Error(body?.error || `Everon didn't accept the PO (error ${res.status}).`);
  }

  const po = body.po as EveronPoResult;
  // Recorded only after Everon has it. If this write fails, the next send
  // still finds the same Everon PO, since Everon keys it on this PO's id.
  const { error } = await db
    .from("overseas_purchase_orders")
    .update({
      everon_po_id: po.id,
      everon_po_number: po.po_number,
      everon_status: po.status,
      everon_sent_at: new Date().toISOString(),
      everon_excluded_line_ids: excludeLineIds,
    })
    .eq("id", poId);
  if (error) throw new Error(`Sent to Everon as ${po.po_number}, but saving that here failed: ${error.message}`);
  return po;
}
