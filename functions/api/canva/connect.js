const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status,
  headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
});

const b64url = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
const randomToken = (size = 32) => {
  const bytes = new Uint8Array(size);
  crypto.getRandomValues(bytes);
  return b64url(bytes);
};
const toBase64Url = value => btoa(unescape(encodeURIComponent(value))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");

async function sign(value, secret) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value)));
}

export async function onRequestPost({ request, env }) {
  const clientId = env.CANVA_CLIENT_ID;
  const redirectUri = env.CANVA_REDIRECT_URI;
  const stateSecret = env.CANVA_OAUTH_STATE_SECRET;
  const supabaseUrl = env.SUPABASE_URL;
  const supabaseAnonKey = env.SUPABASE_ANON_KEY;
  if (!clientId || !redirectUri || !stateSecret || !supabaseUrl || !supabaseAnonKey) {
    return json({ error: "La conexión con Canva todavía no está configurada en el servidor." }, 503);
  }
  let callbackUrl;
  try { callbackUrl = new URL(redirectUri); } catch {
    return json({ error: "La dirección de retorno de Canva no es válida." }, 503);
  }
  const requestOrigin = new URL(request.url).origin;
  if (callbackUrl.origin !== requestOrigin) {
    return json({
      error: "Canva detectó una diferencia entre el dominio configurado y el dominio que recibió la solicitud.",
      diagnostic: {
        dominioConfigurado: callbackUrl.origin,
        dominioRecibido: requestOrigin,
        callbackEsperado: callbackUrl.origin + "/api/canva/callback",
        callbackActual: requestOrigin + "/api/canva/callback"
      }
    }, 503);
  }

  const authorization = request.headers.get("Authorization") || "";
  const accessToken = authorization.startsWith("Bearer ") ? authorization.slice(7).trim() : "";
  if (!accessToken || accessToken.length > 8192) return json({ error: "Inicia sesión en Control de Rifas." }, 401);

  let authResponse;
  try {
    authResponse = await fetch(supabaseUrl.replace(/\/$/, "") + "/auth/v1/user", {
      headers: { apikey: supabaseAnonKey, Authorization: "Bearer " + accessToken }
    });
  } catch {
    return json({ error: "No se pudo validar tu sesión." }, 503);
  }
  if (!authResponse.ok) return json({ error: "Tu sesión expiró. Vuelve a iniciar sesión." }, 401);
  const user = await authResponse.json();
  if (!user || typeof user.id !== "string") return json({ error: "No se pudo validar tu cuenta." }, 401);

  const state = randomToken();
  const verifier = randomToken(48);
  const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const payload = toBase64Url(JSON.stringify({ userId: user.id, state, verifier, issuedAt: Date.now() }));
  const signature = await sign(payload, stateSecret);
  const cookie = "canva_oauth_state=" + payload + "." + signature + "; Path=/api/canva; HttpOnly; Secure; SameSite=Lax; Max-Age=600";

  const scopes = [
    "design:content:read",
    "design:content:write",
    "design:meta:read",
    "asset:read",
    "asset:write",
    "profile:read"
  ].join(" ");

  const authorize = new URL("https://www.canva.com/api/oauth/authorize");
  authorize.searchParams.set("client_id", clientId);
  authorize.searchParams.set("response_type", "code");
  authorize.searchParams.set("scope", scopes);
  authorize.searchParams.set("state", state);
  authorize.searchParams.set("code_challenge", challenge);
  authorize.searchParams.set("code_challenge_method", "S256");
  authorize.searchParams.set("redirect_uri", redirectUri);

  return new Response(JSON.stringify({ authorizationUrl: authorize.toString() }), {
    status: 200,
    headers: { "Content-Type": "application/json; charset=utf-8", "Set-Cookie": cookie, "Cache-Control": "no-store" }
  });
}

export async function onRequest({ request }) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204 });
  return json({ error: "Método no permitido." }, 405);
}
