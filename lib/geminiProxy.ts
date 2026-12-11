/**
 * One place that sends a Gemini `generateContent` request, either:
 *
 *   - directly to Google with a key the USER typed in Settings (BYOK —
 *     their own key, their own quota), or
 *   - through our own server (workers/web-api, POST /v1/gemini/generate),
 *     which holds the app's Gemini key as a Worker secret and checks the
 *     caller's Firebase ID token.
 *
 * The app no longer ships a Gemini key of its own. A key inside the app
 * bundle can be pulled out of any APK/AAB and used from anywhere, which
 * is what got the balancesheet-android Google Cloud project suspended for
 * "hijacked resources" (Nov 30 and Dec 9, 2026). Don't add one back:
 * shared-cost AI calls go through the server path below.
 *
 * Heavy imports (expo-constants, Firebase auth) are required lazily so the
 * pure-logic unit tests that import geminiClassify / geminiParseReceipt in
 * a plain Node environment keep working without native modules.
 */

export const GEMINI_API_ROOT = 'https://generativelanguage.googleapis.com/v1beta/models';

/** Default deployment of workers/web-api. Override with WEB_API_BASE. */
export const DEFAULT_WEB_API_BASE = 'https://nest-web-api.kmaz285.workers.dev';

/** Marker credential: "send this through our server, not with a key". */
export const GEMINI_VIA_SERVER = Object.freeze({ viaServer: true as const });

/** Either the user's own Gemini key (BYOK) or GEMINI_VIA_SERVER. */
export type GeminiCredential = string | typeof GEMINI_VIA_SERVER;

export function hasGeminiCredential(cred: GeminiCredential | null | undefined): boolean {
  if (!cred) return false;
  return typeof cred === 'string' ? cred.trim().length > 0 : cred.viaServer === true;
}

/** Base URL of workers/web-api from the app config, or undefined. */
export function getWebApiBase(): string | undefined {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const Constants = require('expo-constants').default ?? require('expo-constants');
    const extra = (Constants?.expoConfig?.extra ?? {}) as { webApiBase?: string };
    const base = extra.webApiBase?.trim();
    return base ? base.replace(/\/+$/, '') : undefined;
  } catch {
    return undefined;
  }
}

async function getIdToken(): Promise<string | null> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { getCurrentUser } = require('./auth') as typeof import('./auth');
    const user = getCurrentUser();
    return user ? await user.getIdToken() : null;
  } catch {
    return null;
  }
}

/**
 * POST a generateContent body. Returns the raw Response so callers keep
 * their existing status/JSON handling: the server path passes Google's
 * status and JSON envelope through unchanged. Throws on network failure
 * or when the server path isn't usable (no base URL / not signed in);
 * callers already treat a throw as a network error and fall back.
 */
export async function postGenerateContent(
  model: string,
  body: unknown,
  cred: GeminiCredential,
  signal?: AbortSignal,
): Promise<Response> {
  if (typeof cred === 'string') {
    return fetch(`${GEMINI_API_ROOT}/${model}:generateContent`, {
      method: 'POST',
      // Header, not ?key=, so the key doesn't end up in URL logs.
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': cred },
      body: JSON.stringify(body),
      signal,
    });
  }

  const base = getWebApiBase();
  if (!base) throw new Error('AI server not configured for this build');
  const token = await getIdToken();
  if (!token) throw new Error('sign in to use AI');
  return fetch(`${base}/v1/gemini/generate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ model, request: body }),
    signal,
  });
}
