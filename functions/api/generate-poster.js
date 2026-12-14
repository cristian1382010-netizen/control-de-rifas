const SUPABASE_URL = "https://gelaibxhxwghlzrbjleh.supabase.co";
const SUPABASE_ANON_KEY = "sb_publishable_BKbiu7ozv4STtGs4ohcQwQ_gHSVcRsM";

const STYLE_GUIDES = {
  moderno: "modern, bold, vibrant and eye-catching graphic design",
  elegante: "elegant, refined, premium professional graphic design",
  minimalista: "minimalist, clean, balanced composition with restrained details",
  deportivo: "dynamic sports-inspired design, energetic lighting and motion",
  lujoso: "luxury black and gold design, metallic highlights and dramatic lighting",
  colorido: "colorful, youthful, joyful design with vivid harmonious colors"
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
  });
}

export async function onRequestPost({ request, env }) {
  if (!env.AI) return json({ error: "El servicio de IA no está disponible en este momento." }, 503);
  const authorization = request.headers.get("Authorization") || "";
  const token = authorization.startsWith("Bearer ") ? authorization.slice(7).trim() : "";
  if (!token || token.length > 8192) return json({ error: "Inicia sesión para generar un afiche." }, 401);

  let body;
  try {
    const length = Number(request.headers.get("Content-Length") || 0);
    if (length > 4096) return json({ error: "La solicitud es demasiado grande." }, 413);
    body = await request.json();
  } catch {
    return json({ error: "La solicitud no tiene un formato válido." }, 400);
  }

  const style = typeof body.style === "string" ? body.style : "";
  if (!Object.hasOwn(STYLE_GUIDES, style)) return json({ error: "Selecciona un estilo válido." }, 400);
  let extra = typeof body.prompt === "string" ? body.prompt.slice(0, 500) : "";
  extra = extra
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "")
    .replace(/(?:\+?\d[\d\s().-]{7,}\d)/g, "")
    .replace(/https?:\/\/\S+/gi, "")
    .trim();

  const authResponse = await fetch(SUPABASE_URL + "/auth/v1/user", {
    headers: { apikey: SUPABASE_ANON_KEY, Authorization: "Bearer " + token }
  });
  if (!authResponse.ok) return json({ error: "Tu sesión expiró. Vuelve a iniciar sesión." }, 401);
  const user = await authResponse.json();
  if (!user || typeof user.id !== "string") return json({ error: "No se pudo validar tu cuenta." }, 401);

  async function releaseQuota() {
    try {
      await fetch(SUPABASE_URL + "/rest/v1/rpc/release_poster_generation", {
        method: "POST",
        headers: { apikey: SUPABASE_ANON_KEY, Authorization: "Bearer " + token, "Content-Type": "application/json" },
        body: "{}"
      });
    } catch {}
  }

  const quotaResponse = await fetch(SUPABASE_URL + "/rest/v1/rpc/consume_poster_generation", {
    method: "POST",
    headers: {
      apikey: SUPABASE_ANON_KEY,
      Authorization: "Bearer " + token,
      "Content-Type": "application/json"
    },
    body: "{}"
  });
  if (!quotaResponse.ok) {
    return json({ error: "Falta activar el límite seguro de generación en la base de datos. No se ha generado ninguna imagen." }, 503);
  }
  const quota = await quotaResponse.json();
  if (!quota.allowed) {
    if (quota.reason === "user_limit") return json({ error: "Ya utilizaste tus 3 afiches de hoy. El límite se reinicia a medianoche UTC." }, 429);
    return json({ error: "Se alcanzó el límite diario gratuito de afiches de la aplicación. Inténtalo mañana." }, 429);
  }

  const prompt = [
    "Create a premium vertical 9:16 background artwork for a raffle promotional poster.",
    STYLE_GUIDES[style] + ".",
    extra ? "Additional visual direction: " + extra + "." : "",
    "Create only visual artwork, no text, no letters, no digits, no words, no logos, no watermark, no mockup, no frame containing text.",
    "Keep the central and lower-middle areas visually calm and readable so the application can overlay exact raffle information and a number grid later.",
    "Strong visual hierarchy, polished professional finish, high contrast, rich detail, portrait poster composition."
  ].filter(Boolean).join(" ");

  try {
    const generated = await env.AI.run("@cf/black-forest-labs/flux-1-schnell", { prompt, steps: 4 });
    if (!generated || typeof generated.image !== "string" || generated.image.length < 1000) {
      await releaseQuota();
      return json({ error: "El generador no devolvió una imagen válida. Inténtalo nuevamente." }, 502);
    }
    return json({ dataURI: "data:image/jpeg;charset=utf-8;base64," + generated.image, remaining: quota.remaining });
  } catch (error) {
    await releaseQuota();
    const message = String(error && error.message || error || "");
    if (message.includes("3036") || /daily free allocation|10,000 neurons/i.test(message)) {
      return json({ error: "Cloudflare agotó su cuota gratuita diaria de IA. La app seguirá funcionando; vuelve a intentarlo después del reinicio diario." }, 429);
    }
    return json({ error: "El servicio de IA está temporalmente ocupado o no disponible. Tus rifas y boletas no se han modificado." }, 503);
  }
}

export async function onRequest(context) {
  if (context.request.method === "OPTIONS") return new Response(null, { status: 204 });
  return json({ error: "Método no permitido." }, 405);
}
