// Daily automatic backups for Control de Rifas.
// Invoked by Supabase Cron. Deploy with JWT verification disabled;
// this handler authenticates the request with CRON_SECRET instead.
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are injected by Supabase.

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const BUCKET = "control-rifas-backups";
const PAGE_SIZE = 1000;

function sameSecret(a: string, b: string): boolean {
  const left = new TextEncoder().encode(a);
  const right = new TextEncoder().encode(b);
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i++) diff |= left[i] ^ right[i];
  return diff === 0;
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
  if (req.method === "OPTIONS") return new Response("ok");
  if (req.method !== "POST") {
    return Response.json({ error: "Método no permitido." }, { status: 405 });
  }

  const expectedSecret = Deno.env.get("CRON_SECRET") || "";
  const suppliedSecret = req.headers.get("x-cron-secret") || "";
  if (!expectedSecret || !suppliedSecret || !sameSecret(expectedSecret, suppliedSecret)) {
    return Response.json({ error: "No autorizado." }, { status: 401 });
  }

  const url = Deno.env.get("SUPABASE_URL");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !serviceKey) {
    return Response.json({ error: "Falta la configuración interna de Supabase." }, { status: 500 });
  }

  const admin = createClient(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  try {
    // Purge account-recovery archives only after their 30-day retention window.
    const { error: purgeError } = await admin.from("account_recovery_archives")
      .delete().lte("expires_at", new Date().toISOString());
    if (purgeError) throw purgeError;

    const raffles = await fetchAll((from, to) =>
      admin.from("raffles").select("*").order("created_at", { ascending: true }).range(from, to)
    );

    const byOwner = new Map<string, Record<string, unknown>[]>();
    for (const raffle of raffles) {
      const ownerId = String(raffle.owner_id || "");
      if (!ownerId) continue;
      const entries = byOwner.get(ownerId) || [];
      entries.push(raffle);
      byOwner.set(ownerId, entries);
    }

    let backedUp = 0;
    const failures: string[] = [];

    for (const [ownerId, ownerRaffles] of byOwner) {
      try {
        const raffleSnapshots = [];
        for (const raffle of ownerRaffles) {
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

        // Validate the complete snapshot before replacing the previous object.
        const serialized = JSON.stringify(snapshot);
        const verified = JSON.parse(serialized);
        if (
          verified.format !== "CONTROL_RIFAS_BACKUP_V1" ||
          verified.owner_id !== ownerId ||
          !Array.isArray(verified.raffles) ||
          verified.raffles.length !== ownerRaffles.length
        ) {
          throw new Error("La validación de la copia no fue satisfactoria.");
        }

        const { error: uploadError } = await admin.storage.from(BUCKET).upload(
          `${ownerId}/latest.json`,
          new Blob([serialized], { type: "application/json" }),
          { upsert: true, contentType: "application/json", cacheControl: "0" },
        );
        if (uploadError) throw uploadError;
        backedUp++;
      } catch (error) {
        // Never delete the previous backup when creating or uploading its replacement fails.
        console.error("Backup failed for one account:", error instanceof Error ? error.message : "unknown error");
        failures.push(ownerId);
      }
    }

    if (failures.length) {
      return Response.json({
        success: false,
        backed_up_accounts: backedUp,
        failed_accounts: failures.length,
        message: "Algunas copias fallaron; los respaldos anteriores se conservaron.",
      }, { status: 500 });
    }

    return Response.json({
      success: true,
      backed_up_accounts: backedUp,
      message: "Copias automáticas completadas.",
    });
  } catch (error) {
    console.error("Daily backup job failed:", error instanceof Error ? error.message : "unknown error");
    return Response.json({ error: "No se pudo completar el proceso de copias automáticas." }, { status: 500 });
  }
});
