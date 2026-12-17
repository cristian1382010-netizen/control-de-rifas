// Authenticated manual backup for the signed-in Control de Rifas user.
// Deploy with JWT verification enabled. The owner is derived only from a
// Supabase-validated access token; clients cannot choose another owner.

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
  if (!url || !serviceKey) {
    return json({ success: false, message: "Falta la configuración interna de Supabase." }, 500);
  }
  if (!tokenMatch) return json({ success: false, message: "Debes iniciar sesión." }, 401);

  const admin = createClient(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  try {
    const { data: userResult, error: userError } = await admin.auth.getUser(tokenMatch[1]);
    if (userError || !userResult.user) {
      return json({ success: false, message: "La sesión no es válida. Vuelve a iniciar sesión." }, 401);
    }
    const ownerId = userResult.user.id;

    const raffles = await fetchAll((from, to) =>
      admin.from("raffles").select("*").eq("owner_id", ownerId)
        .order("created_at", { ascending: true }).range(from, to)
    );
    if (!raffles.length) {
      return json({ success: false, message: "No hay rifas en esta cuenta para respaldar." }, 404);
    }
    if (raffles.length > 3) {
      return json({ success: false, message: "La cuenta tiene más de 3 rifas y la copia se canceló por seguridad." }, 409);
    }

    const raffleSnapshots = [];
    for (const raffle of raffles) {
      const raffleId = String(raffle.id);
      const tickets = await fetchAll((from, to) =>
        admin.from("tickets").select("*").eq("raffle_id", raffleId)
          .order("number", { ascending: true }).range(from, to)
      );
      raffleSnapshots.push({ raffle, tickets });
    }

    const snapshot = {
      format: "CONTROL_RIFAS_BACKUP_V1",
      created_at: new Date().toISOString(),
      owner_id: ownerId,
      raffle_count: raffleSnapshots.length,
      ticket_count: raffleSnapshots.reduce((sum, item) => sum + item.tickets.length, 0),
      raffles: raffleSnapshots,
    };

    const serialized = JSON.stringify(snapshot);
    const verified = JSON.parse(serialized);
    if (
      verified.format !== "CONTROL_RIFAS_BACKUP_V1" ||
      verified.owner_id !== ownerId ||
      !Array.isArray(verified.raffles) ||
      verified.raffles.length !== raffles.length ||
      verified.ticket_count !== snapshot.ticket_count
    ) {
      throw new Error("La validación de la copia no fue satisfactoria.");
    }

    const { error: uploadError } = await admin.storage.from(BUCKET).upload(
      `${ownerId}/latest.json`,
      new Blob([serialized], { type: "application/json" }),
      { upsert: true, contentType: "application/json", cacheControl: "0" },
    );
    if (uploadError) throw uploadError;

    return json({
      success: true,
      created_at: snapshot.created_at,
      raffle_count: snapshot.raffle_count,
      ticket_count: snapshot.ticket_count,
      message: "Copia manual completada.",
    });
  } catch (error) {
    console.error("Manual backup failed:", error instanceof Error ? error.message : "unknown error");
    return json({
      success: false,
      message: "No se pudo completar la copia manual. La copia anterior se conserva.",
    }, 500);
  }
});
