// Restore missing raffles and tickets from the signed-in user's private cloud backup.
// Existing raffle settings and tickets are never overwritten or deleted.
// Deploy with JWT verification enabled.

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const BUCKET = "control-rifas-backups";
const PAGE_SIZE = 1000;
const MAX_RAFFLES = 3;
const MAX_TICKET_NUMBER = 5000;
const VALID_STATUSES = new Set(["pending", "reserved", "paid"]);

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(body: Record<string, unknown>, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

async function fetchAll<T>(
  fetchPage: (from: number, to: number) => Promise<{ data: T[] | null; error: { message: string } | null }>,
): Promise<T[]> {
  const rows: T[] = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await fetchPage(from, from + PAGE_SIZE - 1);
    if (error) throw new Error(error.message);
    const page = data || [];
    rows.push(...page);
    if (page.length < PAGE_SIZE) return rows;
  }
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ success: false, message: "Método no permitido." }, 405);

  const url = Deno.env.get("SUPABASE_URL");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const authorization = req.headers.get("Authorization") || "";
  const tokenMatch = authorization.match(/^Bearer\s+(.+)$/i);
  if (!url || !serviceKey) return json({ success: false, message: "Falta la configuración interna de Supabase." }, 500);
  if (!tokenMatch) return json({ success: false, message: "Debes iniciar sesión." }, 401);

  const admin = createClient(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  try {
    const { data: userResult, error: userError } = await admin.auth.getUser(tokenMatch[1]);
    if (userError || !userResult.user) return json({ success: false, message: "La sesión no es válida. Vuelve a iniciar sesión." }, 401);
    const ownerId = userResult.user.id;

    const body = await req.json().catch(() => ({}));
    const action = body?.action;
    if (action !== "preview" && action !== "restore") {
      return json({ success: false, message: "Acción no válida." }, 400);
    }

    const { data: file, error: downloadError } = await admin.storage.from(BUCKET).download(`${ownerId}/latest.json`);
    if (downloadError || !file) return json({ success: false, message: "No se encontró una copia de seguridad para esta cuenta." }, 404);

    let snapshot: any;
    try { snapshot = JSON.parse(await file.text()); }
    catch { return json({ success: false, message: "La copia está dañada y no se modificó ningún dato." }, 422); }

    if (
      snapshot?.format !== "CONTROL_RIFAS_BACKUP_V1" ||
      snapshot?.owner_id !== ownerId ||
      !Array.isArray(snapshot?.raffles) ||
      snapshot.raffles.length < 1 ||
      snapshot.raffles.length > MAX_RAFFLES
    ) {
      return json({ success: false, message: "La copia no tiene un formato válido o no corresponde a esta cuenta. No se modificó ningún dato." }, 422);
    }

    const backupIds = new Set<string>();
    let totalBackupTickets = 0;
    for (const entry of snapshot.raffles) {
      const raffle = entry?.raffle;
      const tickets = entry?.tickets;
      if (!raffle?.id || raffle.owner_id !== ownerId || !Array.isArray(tickets) || backupIds.has(String(raffle.id))) {
        return json({ success: false, message: "La copia contiene rifas duplicadas o datos que no pertenecen a esta cuenta. No se modificó ningún dato." }, 422);
      }
      backupIds.add(String(raffle.id));
      const numbers = new Set<number>();
      for (const ticket of tickets) {
        const number = Number(ticket?.number);
        if (
          String(ticket?.raffle_id) !== String(raffle.id) ||
          !Number.isInteger(number) || number < 0 || number >= MAX_TICKET_NUMBER ||
          !VALID_STATUSES.has(String(ticket?.status)) ||
          !String(ticket?.buyer_name || "").trim() ||
          numbers.has(number)
        ) {
          return json({ success: false, message: "La copia contiene boletas inválidas o duplicadas. No se modificó ningún dato." }, 422);
        }
        numbers.add(number);
      }
      totalBackupTickets += tickets.length;
    }

    const currentRaffles = await fetchAll((from, to) =>
      admin.from("raffles").select("id,owner_id").eq("owner_id", ownerId).range(from, to)
    );
    const currentById = new Map(currentRaffles.map((r: any) => [String(r.id), r]));
    const missingRaffles = snapshot.raffles.filter((entry: any) => !currentById.has(String(entry.raffle.id)));

    // Detect an ID collision owned by another account before changing anything.
    for (const entry of missingRaffles) {
      const { data: collision, error } = await admin.from("raffles")
        .select("id,owner_id").eq("id", entry.raffle.id).maybeSingle();
      if (error) throw error;
      if (collision && collision.owner_id !== ownerId) {
        return json({ success: false, message: "Una rifa de la copia está asociada a otra cuenta. No se modificó ningún dato." }, 403);
      }
    }

    if (currentRaffles.length + missingRaffles.length > MAX_RAFFLES) {
      return json({
        success: false,
        message: `La cuenta ya tiene ${currentRaffles.length} rifas y la copia necesita recuperar ${missingRaffles.length} más. El máximo permitido es 3. No se modificó ningún dato.`,
      }, 409);
    }

    const perRaffle = [];
    let existingTicketCount = 0;
    let missingTicketCount = 0;
    for (const entry of snapshot.raffles) {
      const raffleId = String(entry.raffle.id);
      const existing = await fetchAll((from, to) =>
        admin.from("tickets").select("number").eq("raffle_id", raffleId).range(from, to)
      );
      const existingSet = new Set(existing.map((row: any) => Number(row.number)));
      const missing = entry.tickets.filter((ticket: any) => !existingSet.has(Number(ticket.number)));
      existingTicketCount += entry.tickets.length - missing.length;
      missingTicketCount += missing.length;
      perRaffle.push({
        raffle_id: raffleId,
        raffle_title: String(entry.raffle.title || "Rifa"),
        ticket_count: entry.tickets.length,
        existing_ticket_count: entry.tickets.length - missing.length,
        missing_ticket_count: missing.length,
        missing_tickets: missing,
      });
    }

    if (action === "preview") {
      return json({
        success: true,
        created_at: snapshot.created_at,
        raffle_count: snapshot.raffles.length,
        existing_raffle_count: currentRaffles.filter((r: any) => backupIds.has(String(r.id))).length,
        missing_raffle_count: missingRaffles.length,
        ticket_count: totalBackupTickets,
        existing_ticket_count: existingTicketCount,
        missing_ticket_count: missingTicketCount,
        can_restore: missingRaffles.length > 0 || missingTicketCount > 0,
      });
    }

    // Create only missing raffle records. Existing raffle configuration is preserved.
    if (missingRaffles.length) {
      const rows = missingRaffles.map((entry: any) => ({ ...entry.raffle, owner_id: ownerId }));
      const { error: insertRafflesError } = await admin.from("raffles").insert(rows);
      if (insertRafflesError) throw insertRafflesError;
    }

    let restoredTicketCount = 0;
    for (const item of perRaffle) {
      const raffleEntry = snapshot.raffles.find((entry: any) => String(entry.raffle.id) === item.raffle_id);
      const missing = item.missing_tickets as any[];
      for (let i = 0; i < missing.length; i += 200) {
        const rows = missing.slice(i, i + 200).map((ticket: any) => ({
          raffle_id: item.raffle_id,
          number: Number(ticket.number),
          status: ticket.status,
          buyer_name: String(ticket.buyer_name).trim(),
          phone: ticket.phone == null ? null : String(ticket.phone),
          notes: ticket.notes == null ? null : String(ticket.notes),
          reminder: ticket.reminder == null ? null : String(ticket.reminder),
          created_at: ticket.created_at || new Date().toISOString(),
          updated_at: ticket.updated_at || new Date().toISOString(),
        }));
        const { data: inserted, error: insertError } = await admin.from("tickets")
          .upsert(rows, { onConflict: "raffle_id,number", ignoreDuplicates: true })
          .select("number");
        if (insertError) throw insertError;
        restoredTicketCount += inserted?.length || 0;
      }
    }

    return json({
      success: true,
      restored_raffle_count: missingRaffles.length,
      restored_ticket_count: restoredTicketCount,
      skipped_ticket_count: totalBackupTickets - restoredTicketCount,
      message: "Se recuperaron las rifas y boletas faltantes sin reemplazar los datos existentes.",
    });
  } catch (error) {
    console.error("Cloud backup restore failed:", error instanceof Error ? error.message : "unknown error");
    return json({
      success: false,
      message: "No se pudo completar la restauración. Los datos existentes no se reemplazaron.",
    }, 500);
  }
});
