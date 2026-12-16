const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status,
  headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
});
const b64url = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
const fromB64url = value => atob(value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - value.length % 4) % 4));
const clearCookie = "canva_oauth_state=; Path=/api/canva; HttpOnly; Secure; SameSite=Lax; Max-Age=0";

async function sign(value, secret) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value)));
}
async function encrypt(value, keyBytes) {
  const key = await crypto.subtle.importKey("raw", keyBytes, "AES-GCM", false, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(value));
  return b64url(new Uint8Array([...iv, ...new Uint8Array(ciphertext)]));
}
function decodeKey(value) {
  const raw = atob(value);
  const bytes = Uint8Array.from(raw, char => char.charCodeAt(0));
  if (bytes.length !== 32) throw new Error("La clave de cifrado debe contener 32 bytes.");
  return bytes;
}
function redirect(request, status, reason = "", redirectUri = "") {
  const url = new URL("/", request.url);
  url.searchParams.set("canva", status);
  if (reason) url.searchParams.set("canva_reason", reason);
  if (redirectUri) url.searchParams.set("canva_redirect_uri", redirectUri);
  return new Response(null, { status: 302, headers: { Location: url.toString(), "Set-Cookie": clearCookie, "Cache-Control": "no-store" } });
}
function fail(request, reason) {
  return redirect(request, "error", reason);
}
function getCookie(request, name) {
  const cookies = request.headers.get("Cookie") || "";
  const match = cookies.split(";").map(x => x.trim()).find(x => x.startsWith(name + "="));
  return match ? match.slice(name.length + 1) : "";
}

export async function onRequestGet({ request, env }) {
  const url = new URL(request.url);
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const oauthError = url.searchParams.get("error");
  if (oauthError) {
    const allowedOAuthErrors = new Set([
      "access_denied",
      "invalid_request",
      "unauthorized_client",
      "unsupported_response_type",
      "invalid_scope",
      "server_error",
      "temporarily_unavailable"
    ]);
    const safeOAuthError = allowedOAuthErrors.has(oauthError) ? oauthError : "oauth_error";
    const description = (url.searchParams.get("error_description") || "").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 100);
    return redirect(request, "error", "canva_" + safeOAuthError + (description ? "_" + description : ""), env.CANVA_REDIRECT_URI || "no_configurada");
  }
  if (!code || !state) return fail(request, "missing_code_or_state");

  try {
    const stateCookie = getCookie(request, "canva_oauth_state");
    const [payload, suppliedSignature] = stateCookie.split(".");
    if (!payload || !suppliedSignature || !env.CANVA_OAUTH_STATE_SECRET) return fail(request, "state_cookie_missing");
    const expectedSignature = await sign(payload, env.CANVA_OAUTH_STATE_SECRET);
    if (suppliedSignature.length !== expectedSignature.length) return fail(request, "state_signature_length");
    const signatureBytes = Uint8Array.from(atob(suppliedSignature.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - suppliedSignature.length % 4) % 4)), c => c.charCodeAt(0));
    const expectedBytes = Uint8Array.from(atob(expectedSignature.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - expectedSignature.length % 4) % 4)), c => c.charCodeAt(0));
    if (!crypto.subtle || signatureBytes.length !== expectedBytes.length) return fail(request, "state_signature_invalid");
    let mismatch = 0;
    for (let i = 0; i < signatureBytes.length; i++) mismatch |= signatureBytes[i] ^ expectedBytes[i];
    if (mismatch !== 0) return fail(request, "state_signature_mismatch");

    const payloadBytes = Uint8Array.from(fromB64url(payload), char => char.charCodeAt(0));
    const data = JSON.parse(new TextDecoder().decode(payloadBytes));
    if (typeof data.state !== "string" || !data.state) return fail(request, "state_payload_state_missing");
    if (data.state !== state) return fail(request, "state_value_mismatch");
    if (!data.userId || !data.verifier) return fail(request, "state_payload_fields_missing");
    if (!Number.isFinite(Number(data.issuedAt))) return fail(request, "state_payload_timestamp_missing");
    if (Date.now() - data.issuedAt > 600000 || Date.now() < data.issuedAt) return fail(request, "state_expired");

    const tokenResponse = await fetch("https://api.canva.com/rest/v1/oauth/token", {
      method: "POST",
      headers: {
        Authorization: "Basic " + btoa(env.CANVA_CLIENT_ID + ":" + env.CANVA_CLIENT_SECRET),
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json"
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        code_verifier: data.verifier,
        redirect_uri: env.CANVA_REDIRECT_URI
      })
    });
    if (!tokenResponse.ok) return fail(request, "token_exchange_http_" + tokenResponse.status);
    const tokenData = await tokenResponse.json();
    if (!tokenData.access_token || !tokenData.refresh_token || !Number.isFinite(Number(tokenData.expires_in))) return fail(request, "token_response_incomplete");

    const keyBytes = decodeKey(env.CANVA_TOKEN_ENCRYPTION_KEY);
    const [accessEncrypted, refreshEncrypted] = await Promise.all([
      encrypt(tokenData.access_token, keyBytes),
      encrypt(tokenData.refresh_token, keyBytes)
    ]);
    const supabaseUrl = env.SUPABASE_URL.replace(/\/$/, "");
    const saveResponse = await fetch(supabaseUrl + "/rest/v1/user_canva_connections?on_conflict=user_id", {
      method: "POST",
      headers: {
        apikey: env.SUPABASE_SERVICE_ROLE_KEY,
        Authorization: "Bearer " + env.SUPABASE_SERVICE_ROLE_KEY,
        "Content-Type": "application/json",
        Prefer: "resolution=merge-duplicates,return=minimal"
      },
      body: JSON.stringify({
        user_id: data.userId,
        access_token_ciphertext: accessEncrypted,
        refresh_token_ciphertext: refreshEncrypted,
        token_expires_at: new Date(Date.now() + Number(tokenData.expires_in) * 1000).toISOString(),
        scopes: typeof tokenData.scope === "string" ? tokenData.scope.split(" ").filter(Boolean) : [],
        connected_at: new Date().toISOString()
      })
    });
    if (!saveResponse.ok) return fail(request, "supabase_save_http_" + saveResponse.status);
    return redirect(request, "connected");
  } catch (error) {
    const reason = error && error.message === "La clave de cifrado debe contener 32 bytes."
      ? "encryption_key_invalid"
      : "callback_internal_error";
    return fail(request, reason);
  }
}

export async function onRequest({ request }) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204 });
  return json({ error: "Método no permitido." }, 405);
}
