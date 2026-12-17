// Supabase Edge Function: admin-users
// Deploy: supabase functions deploy admin-users
// Required Edge Function secret: ADMIN_EMAIL
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are injected by Supabase.
// Never expose the service-role key to the browser.

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const allowedOrigins = new Set([
  "https://control-de-rifas.pages.dev",
  "https://feat-account-recovery-30-day.control-de-rifas.pages.dev",
  "https://5591c5b4.control-de-rifas.pages.dev",
]);

const corsHeaders = (origin: string | null) => ({
  ...(origin && allowedOrigins.has(origin)
    ? { "Access-Control-Allow-Origin": origin, "Vary": "Origin" }
    : {}),
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
});

const response = (body: unknown, status = 200, origin: string | null = null) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders(origin), "Content-Type": "application/json" },
  });

Deno.serve(async (req: Request) => {
  const origin = req.headers.get("Origin");
  if (req.method === "OPTIONS") {
    if (origin && !allowedOrigins.has(origin)) return new Response("Origen no permitido.", { status: 403 });
    return new Response("ok", { headers: corsHeaders(origin) });
  }
  if (req.method !== "POST") return response({ error: "Método no permitido." }, 405, origin);

  const url = Deno.env.get("SUPABASE_URL");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const adminEmail = (Deno.env.get("ADMIN_EMAIL") || "").trim().toLowerCase();
  if (!url || !serviceKey) {
    return response({ error: "Faltan las variables internas de Supabase." }, 500, origin);
  }

  const authHeader = req.headers.get("Authorization") || "";
  const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";
  if (!token) return response({ error: "Sesión no válida. Inicia sesión nuevamente." }, 401, origin);

  const adminClient = createClient(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  // Validate the caller's access token with Supabase Auth; never trust a client-sent email or user ID.
  const { data: { user }, error: userError } = await adminClient.auth.getUser(token);
  if (userError || !user || !user.email) {
    return response({ error: "La sesión no es válida o ha expirado." }, 401, origin);
  }

  let body: { action?: string } = {};
  try { body = await req.json(); } catch { return response({ error: "Solicitud JSON no válida." }, 400, origin); }

  if (body.action === "delete_my_account") {
    // The database cleanup is one PostgreSQL transaction. If it fails,
    // no public-table changes are committed and Auth remains untouched.
    const { error: cleanupError } = await adminClient.rpc("prepare_account_deletion", {
      p_user_id: user.id,
    });
    if (cleanupError) {
      return response({
        error: "No se pudieron preparar los datos para eliminar la cuenta. No se eliminó la identidad de acceso.",
      }, 500, origin);
    }

    // Auth is a separate service, so it cannot participate in the SQL transaction.
    // The RPC is idempotent: if Auth deletion fails, the signed-in user can retry.
    const { error: deleteError } = await adminClient.auth.admin.deleteUser(user.id);
    if (deleteError) {
      return response({
        error: "Los datos de la cuenta ya se prepararon para eliminación, pero Supabase Auth no pudo borrar el acceso. Intenta nuevamente o contacta al administrador.",
      }, 500, origin);
    }

    return response({
      success: true,
      message: "Cuenta eliminada. Las rifas y boletas se conservarán en un respaldo privado durante 30 días para recuperarlas si vuelves a registrarte con el mismo correo verificado.",
    });
  }

  if (body.action === "list_users") {
    if (!adminEmail) return response({ error: "Falta configurar ADMIN_EMAIL para habilitar la administración." }, 500, origin);
    if (user.email.toLowerCase() !== adminEmail) {
      return response({ error: "No tienes permisos de administrador." }, 403, origin);
    }
    const { data, error } = await adminClient.auth.admin.listUsers({ page: 1, perPage: 1000 });
    if (error) return response({ error: "No se pudo consultar la lista de usuarios." }, 500, origin);
    const users = (data.users || []).map((u) => ({
      id: u.id,
      email: u.email || "",
      created_at: u.created_at,
      last_sign_in_at: u.last_sign_in_at || null,
      email_confirmed_at: u.email_confirmed_at || null,
    }));
    return response({ users, total: users.length }, 200, origin);
  }

  return response({ error: "Acción no reconocida." }, 400, origin);
});
