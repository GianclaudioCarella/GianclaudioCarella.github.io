// Worker entry for the static site.
//
// Only /api/* reaches this script (assets.run_worker_first in wrangler.jsonc).
// Every other request is served by Workers Static Assets exactly as before,
// without running this code. /api/* paths other than the chat endpoints fall
// through to the asset server, which answers with the site's 404 page.

import { isAvailable, isBusyFailure, isConversationId, sendMessage } from './allerac';

interface RateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

interface AssetFetcher {
  fetch(request: Request): Promise<Response>;
}

interface Env {
  ASSETS: AssetFetcher;
  /** Rate Limiting binding: 12 requests per 60 seconds per key (client IP). */
  CHAT_RATE_LIMITER?: RateLimiter;
  /** Feature flag. The chat is off unless this is exactly "true". */
  CHAT_ENABLED?: string;
  /** Public Turnstile site key (not a secret). */
  TURNSTILE_SITE_KEY?: string;
  /** Base URL of the Allerac-one unit. */
  ALLERAC_BASE_URL?: string;
  /** Secret: named, revocable key from the unit's Publish tab. */
  ALLERAC_API_KEY?: string;
  /** Secret: Turnstile widget secret key. */
  TURNSTILE_SECRET_KEY?: string;
}

const MAX_MESSAGE_LENGTH = 2000;
const MAX_BODY_BYTES = 16_384;
const MAX_TURNSTILE_TOKEN_LENGTH = 2048;
const TURNSTILE_ACTION = 'chat';
const TURNSTILE_VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

const PRODUCTION_ORIGINS = new Set([
  'https://gianclaudiocarella.com',
  'https://www.gianclaudiocarella.com',
]);
const PRODUCTION_HOSTNAMES = new Set(['gianclaudiocarella.com', 'www.gianclaudiocarella.com']);
const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

function json(data: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...extraHeaders,
    },
  });
}

function isLocalRequest(url: URL): boolean {
  return LOCAL_HOSTNAMES.has(url.hostname);
}

/** Chat is only live when the flag is on and every required setting is present. */
function isChatReady(env: Env): boolean {
  return (
    env.CHAT_ENABLED === 'true' &&
    Boolean(env.TURNSTILE_SITE_KEY) &&
    Boolean(env.TURNSTILE_SECRET_KEY) &&
    Boolean(env.ALLERAC_API_KEY) &&
    Boolean(env.ALLERAC_BASE_URL) &&
    Boolean(env.CHAT_RATE_LIMITER)
  );
}

function isAllowedOrigin(request: Request, url: URL): boolean {
  const origin = request.headers.get('Origin');
  if (!origin) return false;
  if (PRODUCTION_ORIGINS.has(origin)) return true;
  if (!isLocalRequest(url)) return false;
  try {
    const parsed = new URL(origin);
    return parsed.protocol === 'http:' && LOCAL_HOSTNAMES.has(parsed.hostname);
  } catch {
    return false;
  }
}

async function verifyTurnstile(
  token: string,
  ip: string | null,
  url: URL,
  env: Env,
): Promise<boolean> {
  if (!token || token.length > MAX_TURNSTILE_TOKEN_LENGTH || !env.TURNSTILE_SECRET_KEY) {
    return false;
  }
  const form = new URLSearchParams({ secret: env.TURNSTILE_SECRET_KEY, response: token });
  if (ip) form.set('remoteip', ip);

  let result: { success?: boolean; action?: string; hostname?: string };
  try {
    const response = await fetch(TURNSTILE_VERIFY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form,
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) return false;
    result = (await response.json()) as typeof result;
  } catch {
    // Fail closed on network errors or non-JSON answers.
    return false;
  }

  if (result.success !== true) return false;
  if (result.action !== undefined && result.action !== TURNSTILE_ACTION) return false;
  const allowedHostnames = new Set(PRODUCTION_HOSTNAMES);
  if (isLocalRequest(url)) {
    // Cloudflare's documented Turnstile test keys report hostname "example.com".
    allowedHostnames.add('example.com');
    allowedHostnames.add('localhost');
    allowedHostnames.add('127.0.0.1');
  }
  return typeof result.hostname === 'string' && allowedHostnames.has(result.hostname);
}

interface ChatRequestBody {
  message?: unknown;
  conversationId?: unknown;
  turnstileToken?: unknown;
  locale?: unknown;
}

async function handleChat(request: Request, url: URL, env: Env): Promise<Response> {
  if (!isChatReady(env)) return json({ error: 'chat_disabled' }, 404);
  if (!isAllowedOrigin(request, url)) return json({ error: 'forbidden_origin' }, 403);

  const ip = request.headers.get('CF-Connecting-IP') ?? 'unknown';
  const { success } = await env.CHAT_RATE_LIMITER!.limit({ key: ip });
  if (!success) {
    return json({ error: 'rate_limited' }, 429, { 'Retry-After': '60' });
  }

  const contentType = request.headers.get('Content-Type') ?? '';
  if (!contentType.toLowerCase().includes('application/json')) {
    return json({ error: 'invalid_content_type' }, 415);
  }
  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) return json({ error: 'invalid_message' }, 413);

  let body: ChatRequestBody;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) throw new Error('not an object');
    body = parsed as ChatRequestBody;
  } catch {
    return json({ error: 'invalid_json' }, 400);
  }

  const message = typeof body.message === 'string' ? body.message.trim() : '';
  if (!message || message.length > MAX_MESSAGE_LENGTH) {
    return json({ error: 'invalid_message' }, 400);
  }

  let conversationId: string | undefined;
  if (
    body.conversationId !== undefined &&
    body.conversationId !== null &&
    body.conversationId !== ''
  ) {
    if (!isConversationId(body.conversationId)) return json({ error: 'invalid_conversation' }, 400);
    conversationId = body.conversationId;
  }

  // Only forward a bare or region-qualified locale; the unit rejects malformed ones.
  const locale =
    typeof body.locale === 'string' && /^[a-z]{2}(-[A-Z]{2})?$/.test(body.locale)
      ? body.locale
      : undefined;

  const token = typeof body.turnstileToken === 'string' ? body.turnstileToken : '';
  if (!(await verifyTurnstile(token, ip === 'unknown' ? null : ip, url, env))) {
    return json({ error: 'turnstile_failed' }, 403);
  }

  const result = await sendMessage(
    { baseUrl: env.ALLERAC_BASE_URL!.replace(/\/+$/, ''), apiKey: env.ALLERAC_API_KEY! },
    conversationId,
    message,
    locale,
  );

  if (!result.ok) {
    if (isBusyFailure(result)) {
      return json(
        {
          error: result.code,
          ...(result.conversationId ? { conversationId: result.conversationId } : {}),
          ...(result.retryAfterSeconds !== undefined
            ? { retryAfterSeconds: result.retryAfterSeconds }
            : {}),
        },
        503,
        result.retryAfter ? { 'Retry-After': result.retryAfter } : {},
      );
    }
    // Only forward a public code, never the unit's error message or details.
    switch (result.code) {
      case 'conversation_limit_reached':
      case 'conversation_not_found':
        return json({ error: result.code }, 409);
      case 'assistant_unavailable':
        return json({ error: 'assistant_unavailable' }, 503);
      case 'invalid_message':
        return json({ error: 'invalid_message' }, 400);
      default:
        return json({ error: 'upstream_error' }, 502);
    }
  }
  return json({ conversationId: result.conversationId, reply: result.reply });
}

async function handleConfig(env: Env, url: URL): Promise<Response> {
  const enabled = isChatReady(env);
  if (!enabled) return json({ enabled });
  const config = { enabled, turnstileSiteKey: env.TURNSTILE_SITE_KEY };
  // Only the home page asks whether the unit is reachable before showing the chat.
  if (url.searchParams.get('availability') === '1') {
    let baseUrl = env.ALLERAC_BASE_URL!;
    while (baseUrl.endsWith('/')) baseUrl = baseUrl.slice(0, -1);
    const available = await isAvailable(baseUrl);
    return json({ ...config, available });
  }
  return json(config);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/api/chat/config') {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return json({ error: 'method_not_allowed' }, 405, { Allow: 'GET, HEAD' });
      }
      return handleConfig(env, url);
    }

    if (url.pathname === '/api/chat') {
      if (request.method !== 'POST') {
        return json({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
      }
      return handleChat(request, url, env);
    }

    return env.ASSETS.fetch(request);
  },
};
