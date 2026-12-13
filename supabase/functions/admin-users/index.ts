// Supabase Edge Function: admin-users
// Deploy: supabase functions deploy admin-users
// Required Edge Function secret: ADMIN_EMAIL
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are injected by Supabase.
// Never expose the service-role key to the browser.

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "https://control-de-rifas.pages.dev",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const response = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return response({ error: "Método no permitido." }, 405);

  const url = Deno.env.get("SUPABASE_URL");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const adminEmail = (Deno.env.get("ADMIN_EMAIL") || "").trim().toLowerCase();
  if (!url || !serviceKey) {
    return response({ error: "Faltan las variables internas de Supabase." }, 500);
  }

  const authHeader = req.headers.get("Authorization") || "";
  const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";
  if (!token) return response({ error: "Sesión no válida. Inicia sesión nuevamente." }, 401);

  const adminClient = createClient(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  // Validate the caller's access token with Supabase Auth; never trust a client-sent email or user ID.
  const { data: { user }, error: userError } = await adminClient.auth.getUser(token);
  if (userError || !user || !user.email) {
    return response({ error: "La sesión no es válida o ha expirado." }, 401);
  }

  let body: { action?: string } = {};
  try { body = await req.json(); } catch { return response({ error: "Solicitud JSON no válida." }, 400); }

  if (body.action === "delete_my_account") {
    // Only delete the identity established by the verified bearer token.
    const userId = user.id;
    const { data: ownedRaffles, error: raffleReadError } = await adminClient
      .from("raffles").select("id").eq("owner_id", userId);
    if (raffleReadError) return response({ error: "No se pudieron consultar las rifas de la cuenta." }, 500);

    // Preserve audit history and schedule its deletion 30 days from account deletion.
    // Keep the original deadline on retries rather than extending the retention period.
    const purgeAfter = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
    const { error: auditRetentionError } = await adminClient
      .from("audit_logs")
      .update({ purge_after: purgeAfter })
      .or(`actor_id.eq.${userId},owner_id.eq.${userId}`)
      .is("purge_after", null);
    if (auditRetentionError) {
      return response({ error: "No se pudo programar la conservación temporal de la auditoría. La cuenta sigue activa." }, 500);
    }

    // Detach this user from sessions where they were the assigned administrator.
    // Sessions owned by the user are removed automatically by ON DELETE CASCADE.
    const { error: supportAdminError } = await adminClient
      .from("support_sessions")
      .update({ admin_id: null })
      .eq("admin_id", userId);
    if (supportAdminError) {
      await adminClient.from("audit_logs").update({ purge_after: null }).or(`actor_id.eq.${userId},owner_id.eq.${userId}`).eq("purge_after", purgeAfter);
      return response({ error: "No se pudieron liberar las sesiones de soporte asignadas. La cuenta sigue activa." }, 500);
    }

    const { error: profileDeleteError } = await adminClient.from("profiles").delete().eq("id", userId);
    if (profileDeleteError) {
      await adminClient.from("audit_logs").update({ purge_after: null }).or(`actor_id.eq.${userId},owner_id.eq.${userId}`).eq("purge_after", purgeAfter);
      return response({ error: "No se pudo eliminar el perfil. La cuenta sigue activa." }, 500);
    }

    const raffleIds = (ownedRaffles || []).map((r: { id: string }) => r.id);
    if (raffleIds.length) {
      const { error: ticketDeleteError } = await adminClient.from("tickets").delete().in("raffle_id", raffleIds);
      if (ticketDeleteError) {
        await adminClient.from("audit_logs").update({ purge_after: null }).or(`actor_id.eq.${userId},owner_id.eq.${userId}`).eq("purge_after", purgeAfter);
        return response({ error: "No se pudieron eliminar las boletas asociadas. La cuenta sigue activa." }, 500);
      }
      const { error: raffleDeleteError } = await adminClient.from("raffles").delete().eq("owner_id", userId);
      if (raffleDeleteError) {
        await adminClient.from("audit_logs").update({ purge_after: null }).or(`actor_id.eq.${userId},owner_id.eq.${userId}`).eq("purge_after", purgeAfter);
        return response({ error: "No se pudieron eliminar las rifas. La cuenta sigue activa." }, 500);
      }
    }

    const { error: deleteError } = await adminClient.auth.admin.deleteUser(userId);
    if (deleteError) {
      await adminClient.from("audit_logs").update({ purge_after: null }).or(`actor_id.eq.${userId},owner_id.eq.${userId}`).eq("purge_after", purgeAfter);
      return response({ error: "No se pudo eliminar la cuenta: " + deleteError.message }, 500);
    }
    return response({ success: true, message: "Cuenta y datos asociados eliminados. Los registros de auditoría se conservarán durante 30 días." });
  }

  if (body.action === "list_users") {
    if (!adminEmail) return response({ error: "Falta configurar ADMIN_EMAIL para habilitar la administración." }, 500);
    if (user.email.toLowerCase() !== adminEmail) {
      return response({ error: "No tienes permisos de administrador." }, 403);
    }
    const { data, error } = await adminClient.auth.admin.listUsers({ page: 1, perPage: 1000 });
    if (error) return response({ error: "No se pudo consultar la lista de usuarios." }, 500);
    const users = (data.users || []).map((u) => ({
      id: u.id,
      email: u.email || "",
      created_at: u.created_at,
      last_sign_in_at: u.last_sign_in_at || null,
      email_confirmed_at: u.email_confirmed_at || null,
    }));
    return response({ users, total: users.length });
  }

  return response({ error: "Acción no reconocida." }, 400);
});
