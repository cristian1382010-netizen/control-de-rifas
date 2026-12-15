const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status,
  headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
});

export async function onRequestGet({ request, env }) {
  const authorization = request.headers.get("Authorization") || "";
  const token = authorization.startsWith("Bearer ") ? authorization.slice(7).trim() : "";
  if (!token || token.length > 8192) return json({ error: "Inicia sesión." }, 401);
  const base = (env.SUPABASE_URL || "").replace(/\/$/, "");
  if (!base || !env.SUPABASE_ANON_KEY || !env.SUPABASE_SERVICE_ROLE_KEY) return json({ error: "Configuración incompleta." }, 503);
  const auth = await fetch(base + "/auth/v1/user", { headers: { apikey: env.SUPABASE_ANON_KEY, Authorization: "Bearer " + token } });
  if (!auth.ok) return json({ error: "Tu sesión expiró." }, 401);
  const user = await auth.json();
  if (!user || typeof user.id !== "string") return json({ error: "Sesión no válida." }, 401);
  const response = await fetch(base + "/rest/v1/user_canva_connections?select=connected_at,token_expires_at&user_id=eq." + encodeURIComponent(user.id) + "&limit=1", {
    headers: { apikey: env.SUPABASE_SERVICE_ROLE_KEY, Authorization: "Bearer " + env.SUPABASE_SERVICE_ROLE_KEY }
  });
  if (!response.ok) return json({ error: "No se pudo consultar la conexión." }, 503);
  const rows = await response.json();
  return json({ connected: Array.isArray(rows) && rows.length === 1, connectedAt: rows?.[0]?.connected_at || null });
}

export async function onRequest({ request }) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204 });
  return json({ error: "Método no permitido." }, 405);
}
