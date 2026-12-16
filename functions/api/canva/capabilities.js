const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status,
  headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
});

const fromB64url = value => atob(value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - value.length % 4) % 4));
const toB64url = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");

function decodeKey(value) {
  const raw = atob(value);
  const bytes = Uint8Array.from(raw, char => char.charCodeAt(0));
  if (bytes.length !== 32) throw new Error("invalid_encryption_key");
  return bytes;
}
async function decrypt(value, keyBytes) {
  const packed = Uint8Array.from(fromB64url(value), char => char.charCodeAt(0));
  if (packed.length < 29) throw new Error("invalid_ciphertext");
  const iv = packed.slice(0, 12);
  const ciphertext = packed.slice(12);
  const key = await crypto.subtle.importKey("raw", keyBytes, "AES-GCM", false, ["decrypt"]);
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ciphertext);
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
  const base = (env.SUPABASE_URL || "").replace(/\/$/, "");
  const response = await fetch(base + "/auth/v1/user", {
    headers: { apikey: env.SUPABASE_ANON_KEY, Authorization: "Bearer " + token }
  });
  if (!response.ok) return null;
  const user = await response.json();
  return user && typeof user.id === "string" ? user : null;
}

export async function onRequestGet({ request, env }) {
  const base = (env.SUPABASE_URL || "").replace(/\/$/, "");
  if (!base || !env.SUPABASE_ANON_KEY || !env.SUPABASE_SERVICE_ROLE_KEY || !env.CANVA_TOKEN_ENCRYPTION_KEY || !env.CANVA_CLIENT_ID || !env.CANVA_CLIENT_SECRET) {
    return json({ error: "La consulta de funciones de Canva no está configurada." }, 503);
  }
  try {
    const user = await getUser(request, env);
    if (!user) return json({ error: "Inicia sesión nuevamente en Control de Rifas." }, 401);

    const rowResponse = await fetch(base + "/rest/v1/user_canva_connections?select=access_token_ciphertext,refresh_token_ciphertext,token_expires_at,scopes&user_id=eq." + encodeURIComponent(user.id) + "&limit=1", {
      headers: { apikey: env.SUPABASE_SERVICE_ROLE_KEY, Authorization: "Bearer " + env.SUPABASE_SERVICE_ROLE_KEY }
    });
    if (!rowResponse.ok) return json({ error: "No se pudo consultar la conexión de Canva." }, 503);
    const rows = await rowResponse.json();
    if (!Array.isArray(rows) || rows.length !== 1) return json({ connected: false }, 200);

    const keyBytes = decodeKey(env.CANVA_TOKEN_ENCRYPTION_KEY);
    let accessToken = await decrypt(rows[0].access_token_ciphertext, keyBytes);
    let refreshToken = await decrypt(rows[0].refresh_token_ciphertext, keyBytes);
    let expiresAt = Date.parse(rows[0].token_expires_at || "");
    if (!Number.isFinite(expiresAt) || expiresAt <= Date.now() + 60000) {
      const requestRefresh = refreshToken => fetch("https://api.canva.com/rest/v1/oauth/token", {
        method: "POST",
        headers: {
          Authorization: "Basic " + btoa(env.CANVA_CLIENT_ID + ":" + env.CANVA_CLIENT_SECRET),
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json"
        },
        body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken })
      });
      let refreshResponse = await requestRefresh(refreshToken);
      if (!refreshResponse.ok) {
        // Canva usa refresh tokens de un solo uso. Otra petición puede haberlo renovado primero.
        const latestResponse = await fetch(base + "/rest/v1/user_canva_connections?select=refresh_token_ciphertext&user_id=eq." + encodeURIComponent(user.id) + "&limit=1", {
          headers: { apikey: env.SUPABASE_SERVICE_ROLE_KEY, Authorization: "Bearer " + env.SUPABASE_SERVICE_ROLE_KEY }
        });
        const latestRows = latestResponse.ok ? await latestResponse.json() : [];
        const latestCiphertext = Array.isArray(latestRows) && latestRows.length === 1 ? latestRows[0].refresh_token_ciphertext : "";
        if (latestCiphertext && latestCiphertext !== rows[0].refresh_token_ciphertext) {
          refreshToken = await decrypt(latestCiphertext, keyBytes);
          refreshResponse = await requestRefresh(refreshToken);
        }
      }
      if (!refreshResponse.ok) {
        return json({ connected: true, reconnectRequired: true, error: "Vuelve a conectar tu cuenta de Canva para consultar sus funciones." }, 200);
      }
      const refreshed = await refreshResponse.json();
      if (!refreshed.access_token || !Number.isFinite(Number(refreshed.expires_in))) {
        return json({ connected: true, reconnectRequired: true, error: "Vuelve a conectar tu cuenta de Canva para consultar sus funciones." }, 200);
      }
      accessToken = refreshed.access_token;
      refreshToken = refreshed.refresh_token || refreshToken;
      expiresAt = Date.now() + Number(refreshed.expires_in) * 1000;
      const [accessEncrypted, refreshEncrypted] = await Promise.all([
        encrypt(accessToken, keyBytes),
        encrypt(refreshToken, keyBytes)
      ]);
      const saveResponse = await fetch(base + "/rest/v1/user_canva_connections?on_conflict=user_id", {
        method: "POST",
        headers: {
          apikey: env.SUPABASE_SERVICE_ROLE_KEY,
          Authorization: "Bearer " + env.SUPABASE_SERVICE_ROLE_KEY,
          "Content-Type": "application/json",
          Prefer: "resolution=merge-duplicates,return=minimal"
        },
        body: JSON.stringify({
          user_id: user.id,
          access_token_ciphertext: accessEncrypted,
          refresh_token_ciphertext: refreshEncrypted,
          token_expires_at: new Date(expiresAt).toISOString(),
          scopes: Array.isArray(rows[0].scopes) ? rows[0].scopes : [],
          connected_at: new Date().toISOString()
        })
      });
      if (!saveResponse.ok) return json({ error: "No se pudo actualizar de forma segura la conexión de Canva." }, 503);
    }

    const capabilityResponse = await fetch("https://api.canva.com/rest/v1/users/me/capabilities", {
      headers: { Authorization: "Bearer " + accessToken, Accept: "application/json" }
    });
    if (capabilityResponse.status === 401) {
      return json({ connected: true, reconnectRequired: true, error: "Vuelve a conectar tu cuenta de Canva para consultar sus funciones." }, 200);
    }
    if (!capabilityResponse.ok) {
      let detail = {};
      try { detail = await capabilityResponse.json(); } catch {}
      const code = String(detail.code || detail.error || "");
      const message = String(detail.message || detail.error_description || "");
      const requestId = capabilityResponse.headers.get("x-request-id") || capabilityResponse.headers.get("x-canva-request-id") || "";
      let error = "Canva respondió con error HTTP " + capabilityResponse.status;
      if (code) error += " (" + code.slice(0, 80) + ")";
      if (message) error += ": " + message.slice(0, 240);
      if (capabilityResponse.status === 401) error = "Canva rechazó la autorización (HTTP 401). Vuelve a conectar tu cuenta para renovar los permisos.";
      if (requestId) error += " Referencia: " + requestId;
      return json({ error }, 502);
    }
    const capabilityData = await capabilityResponse.json();
    const capabilities = Array.isArray(capabilityData.capabilities)
      ? capabilityData.capabilities.filter(value => typeof value === "string" && /^[a-z_]{1,50}$/.test(value))
      : [];
    return json({
      connected: true,
      capabilities,
      features: {
        autofill: capabilities.includes("autofill"),
        brandTemplates: capabilities.includes("brand_template"),
        resize: capabilities.includes("resize"),
        designGeneration: capabilities.includes("design_generation"),
        imageGeneration: capabilities.includes("image_generation")
      }
    });
  } catch {
    return json({ error: "No se pudieron consultar las funciones de Canva. Inténtalo nuevamente." }, 500);
  }
}

export async function onRequest({ request }) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204 });
  return json({ error: "Método no permitido." }, 405);
}
