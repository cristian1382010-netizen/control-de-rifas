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
function redirect(request, status) {
  const url = new URL("/", request.url);
  url.searchParams.set("canva", status);
  return new Response(null, { status: 302, headers: { Location: url.toString(), "Set-Cookie": clearCookie, "Cache-Control": "no-store" } });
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
  if (oauthError) return redirect(request, "denied");
  if (!code || !state) return redirect(request, "error");

  try {
    const stateCookie = getCookie(request, "canva_oauth_state");
    const [payload, suppliedSignature] = stateCookie.split(".");
    if (!payload || !suppliedSignature || !env.CANVA_OAUTH_STATE_SECRET) return redirect(request, "error");
    const expectedSignature = await sign(payload, env.CANVA_OAUTH_STATE_SECRET);
    if (suppliedSignature.length !== expectedSignature.length) return redirect(request, "error");
    const signatureBytes = Uint8Array.from(atob(suppliedSignature.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - suppliedSignature.length % 4) % 4)), c => c.charCodeAt(0));
    const expectedBytes = Uint8Array.from(atob(expectedSignature.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - expectedSignature.length % 4) % 4)), c => c.charCodeAt(0));
    if (!crypto.subtle || signatureBytes.length !== expectedBytes.length) return redirect(request, "error");
    let mismatch = 0;
    for (let i = 0; i < signatureBytes.length; i++) mismatch |= signatureBytes[i] ^ expectedBytes[i];
    if (mismatch !== 0) return redirect(request, "error");

    const payloadBytes = Uint8Array.from(fromB64url(payload), char => char.charCodeAt(0));
    const data = JSON.parse(new TextDecoder().decode(payloadBytes));
    if (data.state !== state || !data.userId || !data.verifier || Date.now() - data.issuedAt > 600000 || Date.now() < data.issuedAt) return redirect(request, "error");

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
    if (!tokenResponse.ok) return redirect(request, "error");
    const tokenData = await tokenResponse.json();
    if (!tokenData.access_token || !tokenData.refresh_token || !Number.isFinite(Number(tokenData.expires_in))) return redirect(request, "error");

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
    if (!saveResponse.ok) return redirect(request, "error");
    return redirect(request, "connected");
  } catch {
    return redirect(request, "error");
  }
}

export async function onRequest({ request }) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204 });
  return json({ error: "Método no permitido." }, 405);
}
