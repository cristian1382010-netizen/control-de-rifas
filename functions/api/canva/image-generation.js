const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status,
  headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
});
const fromB64url = value => atob(value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - value.length % 4) % 4));
const toB64url = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");

function decodeKey(value) {
  const bytes = Uint8Array.from(atob(value), char => char.charCodeAt(0));
  if (bytes.length !== 32) throw new Error("invalid_encryption_key");
  return bytes;
}
async function decrypt(value, keyBytes) {
  const packed = Uint8Array.from(fromB64url(value), char => char.charCodeAt(0));
  if (packed.length < 29) throw new Error("invalid_ciphertext");
  const key = await crypto.subtle.importKey("raw", keyBytes, "AES-GCM", false, ["decrypt"]);
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: packed.slice(0, 12) }, key, packed.slice(12));
  return new TextDecoder().decode(plain);
}
async function encrypt(value, keyBytes) {
  const key = await crypto.subtle.importKey("raw", keyBytes, "AES-GCM", false, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(value));
  return toB64url(new Uint8Array([...iv, ...new Uint8Array(ciphertext)]));
}
async function getUser(request, env) {
  const authorization = request.headers.get("Authorization") || "";
  const token = authorization.startsWith("Bearer ") ? authorization.slice(7).trim() : "";
  if (!token || token.length > 8192) return null;
  const response = await fetch(env.SUPABASE_URL.replace(/\/$/, "") + "/auth/v1/user", {
    headers: { apikey: env.SUPABASE_ANON_KEY, Authorization: "Bearer " + token }
  });
  if (!response.ok) return null;
  const user = await response.json();
  return user && typeof user.id === "string" ? user : null;
}
async function refreshCanvaAccessToken(user, env) {
  const base = env.SUPABASE_URL.replace(/\/$/, "");
  const rowResponse = await fetch(base + "/rest/v1/user_canva_connections?select=access_token_ciphertext,refresh_token_ciphertext,token_expires_at,scopes&user_id=eq." + encodeURIComponent(user.id) + "&limit=1", {
    headers: { apikey: env.SUPABASE_SERVICE_ROLE_KEY, Authorization: "Bearer " + env.SUPABASE_SERVICE_ROLE_KEY }
  });
  if (!rowResponse.ok) throw new Error("No se pudo consultar tu conexión de Canva.");
  const rows = await rowResponse.json();
  if (!Array.isArray(rows) || rows.length !== 1) throw new Error("Conecta tu cuenta de Canva desde Cuenta y administración.");
  const keyBytes = decodeKey(env.CANVA_TOKEN_ENCRYPTION_KEY);
  let refreshCiphertext = rows[0].refresh_token_ciphertext;
  let oldRefresh = await decrypt(refreshCiphertext, keyBytes);
  const requestRefresh = refreshToken => fetch("https://api.canva.com/rest/v1/oauth/token", {
    method: "POST",
    headers: {
      Authorization: "Basic " + btoa(env.CANVA_CLIENT_ID + ":" + env.CANVA_CLIENT_SECRET),
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json"
    },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken })
  });
  let response = await requestRefresh(oldRefresh);
  if (!response.ok) {
    // Canva refresh tokens are single-use. Another simultaneous request may have rotated it.
    const latestResponse = await fetch(base + "/rest/v1/user_canva_connections?select=refresh_token_ciphertext&user_id=eq." + encodeURIComponent(user.id) + "&limit=1", {
      headers: { apikey: env.SUPABASE_SERVICE_ROLE_KEY, Authorization: "Bearer " + env.SUPABASE_SERVICE_ROLE_KEY }
    });
    const latestRows = latestResponse.ok ? await latestResponse.json() : [];
    const latestCiphertext = Array.isArray(latestRows) && latestRows.length === 1 ? latestRows[0].refresh_token_ciphertext : "";
    if (latestCiphertext && latestCiphertext !== refreshCiphertext) {
      oldRefresh = await decrypt(latestCiphertext, keyBytes);
      response = await requestRefresh(oldRefresh);
    }
  }
  if (!response.ok) {
    let detail = {};
    try { detail = await response.json(); } catch {}
    const code = String(detail.code || detail.error || "refresh_rejected").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 50);
    const requestId = response.headers.get("x-request-id") || response.headers.get("x-canva-request-id") || "";
    throw new Error("Canva rechazó la renovación (" + code + "). " + (code === "invalid_grant" ? "El permiso de renovación ya fue usado, venció o fue revocado; será necesario autorizar Canva nuevamente." : "Comprueba la configuración OAuth de la aplicación.") + (requestId ? " Referencia: " + requestId : ""));
  }
  const refreshed = await response.json();
  if (!refreshed.access_token || !Number.isFinite(Number(refreshed.expires_in))) {
    throw new Error("Canva no devolvió un permiso renovado válido. Vuelve a conectar tu cuenta.");
  }
  const nextRefresh = refreshed.refresh_token || oldRefresh;
  const expiresAt = Date.now() + Number(refreshed.expires_in) * 1000;
  const [accessCipher, refreshCipher] = await Promise.all([
    encrypt(refreshed.access_token, keyBytes),
    encrypt(nextRefresh, keyBytes)
  ]);
  const save = await fetch(base + "/rest/v1/user_canva_connections?on_conflict=user_id", {
    method: "POST",
    headers: {
      apikey: env.SUPABASE_SERVICE_ROLE_KEY,
      Authorization: "Bearer " + env.SUPABASE_SERVICE_ROLE_KEY,
      "Content-Type": "application/json",
      Prefer: "resolution=merge-duplicates,return=minimal"
    },
    body: JSON.stringify({
      user_id: user.id,
      access_token_ciphertext: accessCipher,
      refresh_token_ciphertext: refreshCipher,
      token_expires_at: new Date(expiresAt).toISOString(),
      scopes: Array.isArray(rows[0].scopes) ? rows[0].scopes : [],
      connected_at: new Date().toISOString()
    })
  });
  if (!save.ok) throw new Error("No se pudo guardar de forma segura el permiso renovado de Canva.");
  return refreshed.access_token;
}
async function getCanvaToken(user, env) {
  const base = env.SUPABASE_URL.replace(/\/$/, "");
  const rowResponse = await fetch(base + "/rest/v1/user_canva_connections?select=access_token_ciphertext,refresh_token_ciphertext,token_expires_at,scopes&user_id=eq." + encodeURIComponent(user.id) + "&limit=1", {
    headers: { apikey: env.SUPABASE_SERVICE_ROLE_KEY, Authorization: "Bearer " + env.SUPABASE_SERVICE_ROLE_KEY }
  });
  if (!rowResponse.ok) throw new Error("No se pudo consultar tu conexión de Canva.");
  const rows = await rowResponse.json();
  if (!Array.isArray(rows) || rows.length !== 1) throw new Error("Conecta tu cuenta de Canva desde Cuenta y administración.");
  const keyBytes = decodeKey(env.CANVA_TOKEN_ENCRYPTION_KEY);
  let accessToken = await decrypt(rows[0].access_token_ciphertext, keyBytes);
  const refreshToken = await decrypt(rows[0].refresh_token_ciphertext, keyBytes);
  const expiresAt = Date.parse(rows[0].token_expires_at || "");
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now() + 60000) {
    const response = await fetch("https://api.canva.com/rest/v1/oauth/token", {
      method: "POST",
      headers: {
        Authorization: "Basic " + btoa(env.CANVA_CLIENT_ID + ":" + env.CANVA_CLIENT_SECRET),
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json"
      },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken })
    });
    if (!response.ok) throw new Error("Vuelve a conectar tu cuenta de Canva para continuar.");
    const refreshed = await response.json();
    if (!refreshed.access_token || !Number.isFinite(Number(refreshed.expires_in))) throw new Error("Vuelve a conectar tu cuenta de Canva para continuar.");
    accessToken = refreshed.access_token;
    const nextRefresh = refreshed.refresh_token || refreshToken;
    const nextExpiry = Date.now() + Number(refreshed.expires_in) * 1000;
    const [accessCipher, refreshCipher] = await Promise.all([encrypt(accessToken, keyBytes), encrypt(nextRefresh, keyBytes)]);
    const save = await fetch(base + "/rest/v1/user_canva_connections?on_conflict=user_id", {
      method: "POST",
      headers: {
        apikey: env.SUPABASE_SERVICE_ROLE_KEY,
        Authorization: "Bearer " + env.SUPABASE_SERVICE_ROLE_KEY,
        "Content-Type": "application/json",
        Prefer: "resolution=merge-duplicates,return=minimal"
      },
      body: JSON.stringify({
        user_id: user.id,
        access_token_ciphertext: accessCipher,
        refresh_token_ciphertext: refreshCipher,
        token_expires_at: new Date(nextExpiry).toISOString(),
        scopes: Array.isArray(rows[0].scopes) ? rows[0].scopes : [],
        connected_at: new Date().toISOString()
      })
    });
    if (!save.ok) throw new Error("No se pudo renovar de forma segura la conexión de Canva.");
  }
  return accessToken;
}
async function canvaError(response) {
  let body = {};
  try { body = await response.json(); } catch {}
  const code = String(body.code || body.error || "");
  const message = String(body.message || body.error_description || "");
  if (code === "credit_quota_exceeded" || response.status === 402 || response.status === 429) {
    return "Canva no pudo generar la imagen porque se alcanzó el límite de IA disponible o hay demasiadas solicitudes. Puedes seguir usando los diseños incluidos sin IA.";
  }
  if (code === "missing_scope") return "Canva requiere permisos adicionales. Desconecta y vuelve a conectar Canva para actualizar los permisos.";
  if (response.status === 401) return "La conexión con Canva expiró. Vuelve a conectar tu cuenta.";
  const requestId = response.headers.get("x-request-id") || response.headers.get("x-canva-request-id") || "";
  return "Canva respondió con error HTTP " + response.status + (code ? " (" + code.slice(0, 80) + ")" : "") + (message ? ": " + message.slice(0, 240) : ".") + (requestId ? " Referencia: " + requestId : "");
}
export async function onRequestPost({ request, env }) {
  if (!env.SUPABASE_URL || !env.SUPABASE_ANON_KEY || !env.SUPABASE_SERVICE_ROLE_KEY || !env.CANVA_TOKEN_ENCRYPTION_KEY || !env.CANVA_CLIENT_ID || !env.CANVA_CLIENT_SECRET) {
    return json({ error: "La generación con Canva no está configurada en el servidor." }, 503);
  }
  try {
    const user = await getUser(request, env);
    if (!user) return json({ error: "Inicia sesión nuevamente en Control de Rifas." }, 401);
    const body = await request.json();
    const token = await getCanvaToken(user, env);
    if (body.action === "create") {
      const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
      if (!prompt || prompt.length > 4000) return json({ error: "Escribe una descripción de imagen de hasta 4.000 caracteres." }, 400);
      let capResponse = await fetch("https://api.canva.com/rest/v1/users/me/capabilities", {
        headers: { Authorization: "Bearer " + token, Accept: "application/json" }
      });
      if (capResponse.status === 401) {
        const renewedToken = await refreshCanvaAccessToken(user, env);
        capResponse = await fetch("https://api.canva.com/rest/v1/users/me/capabilities", {
          headers: { Authorization: "Bearer " + renewedToken, Accept: "application/json" }
        });
      }
      if (!capResponse.ok) {
        let detail = {};
        try { detail = await capResponse.json(); } catch {}
        const code = String(detail.code || detail.error || "");
        const message = String(detail.message || detail.error_description || "");
        const requestId = capResponse.headers.get("x-request-id") || capResponse.headers.get("x-canva-request-id") || "";
        let error = "Canva respondió con error HTTP " + capResponse.status;
        if (code) error += " (" + code.slice(0, 80) + ")";
        if (message) error += ": " + message.slice(0, 240);
        if (capResponse.status === 401) error = "Canva rechazó la autorización (HTTP 401). Desconecta y vuelve a conectar tu cuenta para renovar los permisos.";
        if (requestId) error += " Referencia: " + requestId;
        return json({ error }, 502);
      }
      const caps = await capResponse.json();
      if (!Array.isArray(caps.capabilities) || !caps.capabilities.includes("image_generation")) {
        return json({ error: "La generación de imágenes con IA no está habilitada en esta cuenta. Puedes usar los estilos y el editor incluidos gratis." }, 403);
      }
      // Consume el cupo en el servidor antes de iniciar cualquier generación facturable.
      // El RPC usa el JWT validado del usuario: auth.uid() determina la identidad y los límites se aplican atómicamente en Postgres.
      const authorization = request.headers.get("Authorization") || "";
      const quotaResponse = await fetch(env.SUPABASE_URL.replace(/\\/$/, "") + "/rest/v1/rpc/consume_poster_generation", {
        method: "POST",
        headers: {
          apikey: env.SUPABASE_ANON_KEY,
          Authorization: authorization,
          "Content-Type": "application/json",
          Accept: "application/json"
        },
        body: "{}"
      });
      if (!quotaResponse.ok) {
        return json({ error: "No fue posible comprobar tu límite diario de generación. No se inició ninguna solicitud a Canva; inténtalo más tarde." }, 503);
      }
      let quota;
      try { quota = await quotaResponse.json(); }
      catch { return json({ error: "No fue posible comprobar tu límite diario. No se inició ninguna solicitud a Canva." }, 503); }
      if (!quota || quota.allowed !== true) {
        const globalLimit = quota && quota.reason === "global_limit";
        return json({
          error: globalLimit
            ? "Se alcanzó el límite diario de generación de imágenes de Control de Rifas. Inténtalo mañana."
            : "Alcanzaste tu límite de 3 generaciones de imágenes por día. Inténtalo mañana.",
          code: globalLimit ? "daily_global_limit" : "daily_user_limit",
          remaining: Number.isInteger(quota && quota.remaining) ? quota.remaining : 0,
          dailyLimit: 3
        }, 429);
      }

      const createResponse = await fetch("https://api.canva.com/rest/v1/image-generations", {
        method: "POST",
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          prompt,
          aspect_ratio: "portrait_2_3",
          idempotency_key: crypto.randomUUID(),
          asset_upload: { type: "upload", asset_name: "Afiche Control de Rifas - imagen IA" }
        })
      });
      if (!createResponse.ok) return json({ error: await canvaError(createResponse) }, createResponse.status === 403 ? 403 : 502);
      const result = await createResponse.json();
      if (!result.job || !result.job.id) return json({ error: "Canva no devolvió el identificador de generación." }, 502);
      return json({ status: result.job.status || "in_progress", jobId: result.job.id, remaining: Number.isInteger(quota.remaining) ? quota.remaining : null, dailyLimit: 3 });
    }
    if (body.action === "status") {
      const jobId = typeof body.jobId === "string" ? body.jobId : "";
      if (!/^[A-Za-z0-9_-]{8,80}$/.test(jobId)) return json({ error: "Identificador de generación no válido." }, 400);
      const statusResponse = await fetch("https://api.canva.com/rest/v1/image-generations/" + encodeURIComponent(jobId), {
        headers: { Authorization: "Bearer " + token, Accept: "application/json" }
      });
      if (!statusResponse.ok) return json({ error: await canvaError(statusResponse) }, statusResponse.status === 404 ? 404 : 502);
      const payload = await statusResponse.json();
      const job = payload.job || {};
      if (job.status === "failed") return json({ status: "failed", error: job.error && job.error.message ? job.error.message : "Canva no pudo generar esta imagen." });
      if (job.status !== "success") return json({ status: "in_progress" });
      const imageUrl = job.result && job.result.image && job.result.image.url;
      if (!imageUrl || !imageUrl.startsWith("https://")) return json({ error: "Canva terminó, pero no entregó la imagen." }, 502);
      const imageResponse = await fetch(imageUrl);
      if (!imageResponse.ok) return json({ error: "No se pudo recuperar la imagen generada desde Canva." }, 502);
      const mime = imageResponse.headers.get("Content-Type") || "image/png";
      if (!/^image\/(png|jpeg|webp)/i.test(mime)) return json({ error: "Canva devolvió un formato de imagen no compatible." }, 502);
      const bytes = new Uint8Array(await imageResponse.arrayBuffer());
      if (!bytes.length || bytes.length > 8 * 1024 * 1024) return json({ error: "La imagen generada supera el tamaño permitido de 8 MB." }, 413);
      let binary = "";
      for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      const asset = job.result.image.asset || null;
      return json({
        status: "success",
        dataUrl: "data:" + mime.split(";")[0] + ";base64," + btoa(binary),
        width: job.result.image.width || null,
        height: job.result.image.height || null,
        assetName: asset && asset.name ? asset.name : "Imagen IA de Canva"
      });
    }
    return json({ error: "Acción no válida." }, 400);
  } catch (error) {
    return json({ error: error && error.message ? error.message : "No se pudo completar la generación con Canva." }, 500);
  }
}
export async function onRequest({ request }) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204 });
  return json({ error: "Método no permitido." }, 405);
}
