/**
 * nest-web-api: the small server the NestExpenseTracker website needs.
 *
 *   GET  /v1/premium        -> { premium: boolean }   RevenueCat entitlement for the signed-in user
 *   POST /v1/parse-receipt  -> parsed receipt JSON    Workers AI vision, Premium only
 *   POST /v1/gemini/generate -> Gemini generateContent envelope (mobile app's AI parse/classify)
 *
 * /v1/gemini/generate holds the app's Gemini key as a Worker secret so it never ships inside
 * the mobile app (a key in the APK got the balancesheet-android Cloud project suspended).
 * It only forwards text prompts to an allow-listed model, caps prompt and output size, and
 * limits each signed-in user to GEMINI_DAILY_LIMIT calls a day.
 *
 * Every request must carry a Firebase ID token (Authorization: Bearer ...). It is verified
 * here against Google's public keys, so the uid cannot be spoofed.
 */

interface Env {
  AI: { run: (model: string, input: unknown) => Promise<{ response?: string }> };
  FIREBASE_PROJECT_ID: string;
  ALLOWED_ORIGINS: string;
  REVENUECAT_API_KEY?: string;
  /** Secret: the app's Gemini API key (wrangler secret put GEMINI_API_KEY). */
  GEMINI_API_KEY?: string;
  /** Optional per-user daily cap for /v1/gemini/generate (default 200). */
  GEMINI_DAILY_LIMIT?: string;
  /**
   * Optional KV namespace for the daily cap, shared across isolates. KV has no atomic
   * increment, so a burst of parallel calls can slip a few past the cap; it bounds abuse,
   * it isn't an exact meter. Without it the cap is per-isolate, best effort.
   */
  GEMINI_USAGE?: {
    get: (key: string) => Promise<string | null>;
    put: (key: string, value: string, opts?: { expirationTtl?: number }) => Promise<void>;
  };
}

const PREMIUM_ENTITLEMENT_ID = 'premium';
const JWKS_URL = 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';
const VISION_MODEL = '@cf/meta/llama-3.2-11b-vision-instruct';
const MAX_IMAGE_BYTES = 6 * 1024 * 1024;

const GEMINI_ALLOWED_MODELS = new Set(['gemini-2.5-flash']);
// The app's receipt prompt is ~9k chars of instructions + up to 8k of OCR + up to 3
// correction examples (1.5k OCR each plus their item lists), so leave room for that.
const GEMINI_MAX_PROMPT_CHARS = 60_000;
const GEMINI_MAX_OUTPUT_TOKENS = 4096;
const GEMINI_MAX_BODY_BYTES = 192 * 1024;
const GEMINI_DEFAULT_DAILY_LIMIT = 200;
const geminiUsageFallback = new Map<string, number>();

type Jwk = JsonWebKey & { kid: string };
let jwksCache: { keys: Jwk[]; at: number } | null = null;

const b64urlToBytes = (s: string): Uint8Array => {
  const b = atob(s.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(s.length / 4) * 4, '='));
  return Uint8Array.from(b, (c) => c.charCodeAt(0));
};
const decodeJson = (s: string) => JSON.parse(new TextDecoder().decode(b64urlToBytes(s)));

async function getKeys(): Promise<Jwk[]> {
  if (jwksCache && Date.now() - jwksCache.at < 60 * 60 * 1000) return jwksCache.keys;
  const res = await fetch(JWKS_URL);
  if (!res.ok) throw new Error('jwks');
  const { keys } = (await res.json()) as { keys: Jwk[] };
  jwksCache = { keys, at: Date.now() };
  return keys;
}

/** Returns the Firebase uid for a valid ID token, otherwise null. */
async function verifyIdToken(token: string, projectId: string): Promise<string | null> {
  try {
    const [h, p, sig] = token.split('.');
    if (!h || !p || !sig) return null;
    const header = decodeJson(h);
    const claims = decodeJson(p);
    if (header.alg !== 'RS256') return null;
    const now = Math.floor(Date.now() / 1000);
    if (claims.aud !== projectId || claims.iss !== `https://securetoken.google.com/${projectId}`) return null;
    if (typeof claims.exp !== 'number' || claims.exp < now || typeof claims.sub !== 'string' || !claims.sub) return null;
    const jwk = (await getKeys()).find((k) => k.kid === header.kid);
    if (!jwk) return null;
    const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
    const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64urlToBytes(sig), new TextEncoder().encode(`${h}.${p}`));
    return ok ? (claims.sub as string) : null;
  } catch {
    return null;
  }
}

async function isPremium(uid: string, env: Env): Promise<boolean | null> {
  if (!env.REVENUECAT_API_KEY) return null; // not configured
  const res = await fetch(`https://api.revenuecat.com/v1/subscribers/${encodeURIComponent(uid)}`, {
    headers: { Authorization: `Bearer ${env.REVENUECAT_API_KEY}`, 'Content-Type': 'application/json' },
  });
  if (res.status === 404) return false;
  if (!res.ok) return null;
  const body = (await res.json()) as { subscriber?: { entitlements?: Record<string, { expires_date: string | null }> } };
  const ent = body.subscriber?.entitlements?.[PREMIUM_ENTITLEMENT_ID];
  if (!ent) return false;
  return ent.expires_date === null || new Date(ent.expires_date).getTime() > Date.now();
}

const PARSE_PROMPT = `You read a photo of a store receipt. Reply with ONLY a JSON object, no prose:
{"storeName": string, "date": "YYYY-MM-DD" or null, "totalAmount": number, "subtotalAmount": number or null, "taxAmount": number or null,
 "category": one of Groceries|Electronics|Dining|Pharmacy|Gas|Clothing|Entertainment|Travel|Healthcare|Electricity|Other,
 "lineItems": [{"name": string, "amount": number}]}
Amounts are plain numbers in the receipt's own currency. Use a negative amount for discounts. If a value is unreadable use null.`;

type GeminiPart = { text?: unknown };
type GeminiContent = { role?: unknown; parts?: unknown };

/**
 * Validate the app's generateContent request and rebuild it from allowed fields only:
 * text parts, and a generationConfig with output tokens capped. Returns null if invalid.
 */
function sanitizeGeminiRequest(raw: unknown): { contents: unknown[]; generationConfig: Record<string, unknown> } | null {
  if (!raw || typeof raw !== 'object') return null;
  const { contents, generationConfig } = raw as { contents?: unknown; generationConfig?: unknown };
  if (!Array.isArray(contents) || contents.length === 0 || contents.length > 4) return null;
  let chars = 0;
  const cleanContents: unknown[] = [];
  for (const c of contents as GeminiContent[]) {
    if (!c || typeof c !== 'object' || !Array.isArray(c.parts) || c.parts.length === 0) return null;
    const role = c.role === 'model' ? 'model' : 'user';
    const parts: { text: string }[] = [];
    for (const p of c.parts as GeminiPart[]) {
      if (!p || typeof p.text !== 'string') return null; // text only: no images, files or tools
      chars += p.text.length;
      parts.push({ text: p.text });
    }
    cleanContents.push({ role, parts });
  }
  if (chars > GEMINI_MAX_PROMPT_CHARS) return null;

  const gc = (generationConfig && typeof generationConfig === 'object' ? generationConfig : {}) as Record<string, unknown>;
  const cleanConfig: Record<string, unknown> = {};
  for (const k of ['temperature', 'responseMimeType', 'responseSchema', 'thinkingConfig']) {
    if (gc[k] !== undefined) cleanConfig[k] = gc[k];
  }
  const requested = typeof gc.maxOutputTokens === 'number' ? gc.maxOutputTokens : GEMINI_MAX_OUTPUT_TOKENS;
  cleanConfig.maxOutputTokens = Math.max(1, Math.min(requested, GEMINI_MAX_OUTPUT_TOKENS));
  return { contents: cleanContents, generationConfig: cleanConfig };
}

/** Counts one call for this uid today (approximate under parallel calls, see GEMINI_USAGE). Returns false once the cap is reached. */
async function takeGeminiQuota(uid: string, env: Env): Promise<boolean> {
  const limit = Number(env.GEMINI_DAILY_LIMIT) > 0 ? Number(env.GEMINI_DAILY_LIMIT) : GEMINI_DEFAULT_DAILY_LIMIT;
  const key = `gemini:${uid}:${new Date().toISOString().slice(0, 10)}`;
  if (env.GEMINI_USAGE) {
    const used = Number((await env.GEMINI_USAGE.get(key)) ?? '0');
    if (used >= limit) return false;
    await env.GEMINI_USAGE.put(key, String(used + 1), { expirationTtl: 2 * 24 * 60 * 60 });
    return true;
  }
  const used = geminiUsageFallback.get(key) ?? 0;
  if (used >= limit) return false;
  geminiUsageFallback.set(key, used + 1);
  return true;
}

function cors(req: Request, env: Env): Record<string, string> {
  const origin = req.headers.get('Origin') ?? '';
  const allowed = env.ALLOWED_ORIGINS.split(',').map((s) => s.trim());
  return {
    'Access-Control-Allow-Origin': allowed.includes(origin) ? origin : allowed[0],
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    Vary: 'Origin',
  };
}

const json = (data: unknown, status: number, headers: Record<string, string>) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', ...headers } });

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const headers = cors(req, env);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers });

    const url = new URL(req.url);
    const bearer = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '');
    const uid = bearer ? await verifyIdToken(bearer, env.FIREBASE_PROJECT_ID) : null;
    if (!uid) return json({ error: 'unauthorized' }, 401, headers);

    if (url.pathname === '/v1/premium' && req.method === 'GET') {
      const premium = await isPremium(uid, env);
      if (premium === null) return json({ error: 'premium check unavailable' }, 503, headers);
      return json({ premium }, 200, headers);
    }

    if (url.pathname === '/v1/parse-receipt' && req.method === 'POST') {
      const premium = await isPremium(uid, env);
      if (premium === null) return json({ error: 'premium check unavailable' }, 503, headers);
      if (!premium) return json({ error: 'premium required' }, 402, headers);
      let body: { image?: string };
      try {
        body = (await req.json()) as { image?: string };
      } catch {
        return json({ error: 'invalid body' }, 400, headers);
      }
      const image = body.image ?? '';
      if (!/^data:image\/(png|jpe?g|webp);base64,/.test(image)) return json({ error: 'send a PNG, JPEG or WebP data URL' }, 400, headers);
      if (image.length * 0.75 > MAX_IMAGE_BYTES) return json({ error: 'image too large' }, 413, headers);
      try {
        const out = await env.AI.run(VISION_MODEL, { messages: [{ role: 'user', content: [{ type: 'text', text: PARSE_PROMPT }, { type: 'image_url', image_url: { url: image } }] }], max_tokens: 1500 });
        const text = out.response ?? '';
        const start = text.indexOf('{');
        const end = text.lastIndexOf('}');
        if (start < 0 || end < start) return json({ error: 'could not read the receipt' }, 422, headers);
        return json({ receipt: JSON.parse(text.slice(start, end + 1)) }, 200, headers);
      } catch {
        return json({ error: 'could not read the receipt' }, 422, headers);
      }
    }

    if (url.pathname === '/v1/gemini/generate' && req.method === 'POST') {
      if (!env.GEMINI_API_KEY) return json({ error: 'ai not configured' }, 503, headers);
      if (Number(req.headers.get('Content-Length') ?? '0') > GEMINI_MAX_BODY_BYTES) {
        return json({ error: 'request too large' }, 413, headers);
      }
      let body: { model?: unknown; request?: unknown };
      try {
        body = (await req.json()) as { model?: unknown; request?: unknown };
      } catch {
        return json({ error: 'invalid body' }, 400, headers);
      }
      const model = typeof body.model === 'string' ? body.model : '';
      if (!GEMINI_ALLOWED_MODELS.has(model)) return json({ error: 'model not allowed' }, 400, headers);
      const clean = sanitizeGeminiRequest(body.request);
      if (!clean) return json({ error: 'invalid request' }, 400, headers);
      if (!(await takeGeminiQuota(uid, env))) return json({ error: 'daily AI limit reached' }, 429, headers);
      let upstream: Response;
      try {
        upstream = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY },
          body: JSON.stringify(clean),
        });
      } catch {
        return json({ error: 'ai unavailable' }, 502, headers);
      }
      // A problem with OUR key is a server fault, not the caller's, so don't pass 401/403 through.
      const status = upstream.status === 401 || upstream.status === 403 ? 502 : upstream.status;
      return new Response(await upstream.text(), { status, headers: { 'Content-Type': 'application/json', ...headers } });
    }

    return json({ error: 'not found' }, 404, headers);
  },
};
