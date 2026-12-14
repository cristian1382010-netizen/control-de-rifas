// Restore missing tickets from the signed-in user's private cloud backup.
// Existing tickets are never updated or deleted. Deploy with JWT verification enabled.

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const BUCKET = "control-rifas-backups";
const PAGE_SIZE = 1000;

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

    const snapshot = JSON.parse(await file.text());
    if (
      snapshot?.format !== "CONTROL_RIFAS_BACKUP_V1" ||
      snapshot?.owner_id !== ownerId ||
      !Array.isArray(snapshot?.raffles) ||
      snapshot.raffles.length !== 1 ||
      !Array.isArray(snapshot.raffles[0]?.tickets)
    ) {
      return json({ success: false, message: "La copia no tiene un formato válido o contiene varias rifas. No se modificó ningún dato." }, 422);
    }

    const backupRaffle = snapshot.raffles[0].raffle;
    const backupTickets = snapshot.raffles[0].tickets;
    if (!backupRaffle?.id || backupRaffle.owner_id !== ownerId) {
      return json({ success: false, message: "La copia no pertenece a esta cuenta. No se modificó ningún dato." }, 403);
    }

    const { data: activeRaffle, error: raffleError } = await admin.from("raffles")
      .select("id,owner_id")
      .eq("owner_id", ownerId)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (raffleError) throw raffleError;
    if (!activeRaffle) {
      return json({ success: false, message: "No hay una rifa activa en esta cuenta. Abre primero la aplicación para inicializarla." }, 409);
    }

    const { data: sameBackupRaffle, error: backupRaffleError } = await admin.from("raffles")
      .select("id,owner_id")
      .eq("id", backupRaffle.id)
      .maybeSingle();
    if (backupRaffleError) throw backupRaffleError;
    if (sameBackupRaffle && sameBackupRaffle.owner_id !== ownerId) {
      return json({ success: false, message: "La rifa de la copia no pertenece a esta cuenta." }, 403);
    }
    if (sameBackupRaffle && sameBackupRaffle.id !== activeRaffle.id) {
      return json({ success: false, message: "La copia corresponde a otra rifa de esta cuenta. No se modificó ningún dato." }, 409);
    }

    const targetRaffleId = sameBackupRaffle ? backupRaffle.id : activeRaffle.id;
    const existingNumbers = await fetchAll((from, to) =>
      admin.from("tickets").select("number").eq("raffle_id", targetRaffleId).range(from, to)
    );
    if (!sameBackupRaffle && existingNumbers.length > 0) {
      return json({ success: false, message: "La rifa actual ya tiene boletas y no coincide con la rifa de la copia. No se modificó ningún dato." }, 409);
    }
    const existingSet = new Set(existingNumbers.map((row: { number: number }) => Number(row.number)));

    const validTickets = backupTickets.filter((ticket: Record<string, unknown>) =>
      Number.isInteger(Number(ticket.number)) &&
      Number(ticket.number) >= 0 &&
      Number(ticket.number) < 5000 &&
      ["pending", "reserved", "paid"].includes(String(ticket.status)) &&
      String(ticket.buyer_name || "").trim().length > 0
    );
    if (validTickets.length !== backupTickets.length) {
      return json({ success: false, message: "La copia contiene boletas con datos inválidos. No se modificó ningún dato." }, 422);
    }

    const missingTickets = validTickets.filter((ticket: Record<string, unknown>) =>
      !existingSet.has(Number(ticket.number))
    );

    if (action === "preview") {
      return json({
        success: true,
        created_at: snapshot.created_at,
        ticket_count: validTickets.length,
        existing_ticket_count: validTickets.length - missingTickets.length,
        missing_ticket_count: missingTickets.length,
      });
    }

    let restoredCount = 0;
    for (let i = 0; i < missingTickets.length; i += 200) {
      const rows = missingTickets.slice(i, i + 200).map((ticket: Record<string, unknown>) => ({
        raffle_id: targetRaffleId,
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
      restoredCount += inserted?.length || 0;
    }

    return json({
      success: true,
      restored_ticket_count: restoredCount,
      skipped_ticket_count: validTickets.length - restoredCount,
      message: "Se agregaron las boletas faltantes sin reemplazar las existentes.",
    });
  } catch (error) {
    console.error("Cloud backup restore failed:", error instanceof Error ? error.message : "unknown error");
    return json({
      success: false,
      message: "No se pudo completar la restauración. Las boletas existentes no se reemplazaron.",
    }, 500);
  }
});
