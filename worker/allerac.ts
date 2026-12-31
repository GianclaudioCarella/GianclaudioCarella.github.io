// Allerac-one Control API v1 client.
//
// The exact response shape of career.allerac.ai is still to be confirmed with a
// real request once the unit exists. Every assumption about that shape lives in
// this file (see "Response parsing" below), so adjusting it later is a change
// in one place.

export interface AlleracConfig {
  baseUrl: string;
  apiKey: string;
}

type AlleracFailure =
  | { ok: false; code: 'conversation_limit_reached' | 'upstream_error' }
  | { ok: false; code: 'concurrency_limited'; conversationId?: string; retryAfter?: string };

export type AlleracResult = { ok: true; conversationId: string; reply: string } | AlleracFailure;

const UPSTREAM_TIMEOUT_MS = 60_000;
const CONVERSATION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

export function isConversationId(value: unknown): value is string {
  return typeof value === 'string' && CONVERSATION_ID_PATTERN.test(value);
}

// ---------------------------------------------------------------------------
// Response parsing. Documented envelope:
//   create:  {"data": {"conversation": {"id": "..."}}}
//   message: {"data": {"message": {"content": "..."}, "events": [...]}}
//   error:   {"error": {"code": "conversation_limit_reached", ...}}
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** Returns the conversation id from a create-conversation response, or null. */
export function parseConversationId(payload: unknown): string | null {
  if (!isRecord(payload)) return null;
  const data = isRecord(payload.data) ? payload.data : payload;
  const conversation = isRecord(data.conversation) ? data.conversation : null;
  const id = conversation?.id ?? data.id;
  return isConversationId(id) ? id : null;
}

/** Returns the assistant reply text from a send-message response, or null. */
export function parseReply(payload: unknown): string | null {
  if (!isRecord(payload)) return null;
  const data = isRecord(payload.data) ? payload.data : payload;
  const message = data.message;
  if (isRecord(message) && typeof message.content === 'string') return message.content;
  if (typeof message === 'string') return message;
  if (typeof data.reply === 'string') return data.reply;
  if (typeof data.content === 'string') return data.content;
  return null;
}

/** Returns the upstream error code, or null when the body has none. */
export function parseErrorCode(payload: unknown): string | null {
  if (!isRecord(payload)) return null;
  const error = payload.error;
  if (isRecord(error) && typeof error.code === 'string') return error.code;
  if (typeof error === 'string') return error;
  if (typeof payload.code === 'string') return payload.code;
  return null;
}

// ---------------------------------------------------------------------------

async function readJson(response: Response): Promise<unknown> {
  const text = await response.text();
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/** Maps concurrency_limited from either upstream endpoint to a distinct failure. */
function concurrencyFailure(response: Response, payload: unknown): AlleracFailure | null {
  if (parseErrorCode(payload) !== 'concurrency_limited') return null;
  const retryAfter = response.headers.get('Retry-After')?.trim();
  return retryAfter
    ? { ok: false, code: 'concurrency_limited', retryAfter }
    : { ok: false, code: 'concurrency_limited' };
}

async function createConversation(
  config: AlleracConfig,
  title: string,
): Promise<string | AlleracFailure> {
  const response = await fetch(`${config.baseUrl}/api/v1/conversations`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ title }),
    signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
  });
  const payload = await readJson(response);
  if (!response.ok) {
    console.error(JSON.stringify({ event: 'allerac_create_failed', status: response.status }));
    return concurrencyFailure(response, payload) ?? { ok: false, code: 'upstream_error' };
  }
  const id = parseConversationId(payload);
  if (!id) {
    console.error(JSON.stringify({ event: 'allerac_create_unparsed', status: response.status }));
    return { ok: false, code: 'upstream_error' };
  }
  return id;
}

/**
 * Sends one visitor message. Creates a conversation first when none is given.
 * Never sends model or provider: the unit picks the model itself.
 */
export async function sendMessage(
  config: AlleracConfig,
  conversationId: string | undefined,
  message: string,
  locale: string | undefined,
): Promise<AlleracResult> {
  try {
    let activeId = conversationId;
    if (!activeId) {
      const created = await createConversation(config, message.slice(0, 50));
      if (typeof created !== 'string') return created;
      activeId = created;
    }

    const body: Record<string, string> = { message };
    if (locale) body.locale = locale;

    const response = await fetch(
      `${config.baseUrl}/api/v1/conversations/${encodeURIComponent(activeId)}/messages`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${config.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      },
    );
    const payload = await readJson(response);

    if (!response.ok) {
      const code = parseErrorCode(payload);
      console.error(
        JSON.stringify({ event: 'allerac_message_failed', status: response.status, code }),
      );
      const busy = concurrencyFailure(response, payload);
      if (busy && !busy.ok && busy.code === 'concurrency_limited') {
        // Reuse the conversation already created for this message when retrying.
        return { ...busy, conversationId: activeId };
      }
      return {
        ok: false,
        code:
          code === 'conversation_limit_reached' ? 'conversation_limit_reached' : 'upstream_error',
      };
    }

    const reply = parseReply(payload);
    if (reply === null) {
      console.error(JSON.stringify({ event: 'allerac_message_unparsed', status: response.status }));
      return { ok: false, code: 'upstream_error' };
    }
    return { ok: true, conversationId: activeId, reply };
  } catch (error) {
    console.error(
      JSON.stringify({
        event: 'allerac_network_error',
        message: error instanceof Error ? error.message : String(error),
      }),
    );
    return { ok: false, code: 'upstream_error' };
  }
}

/**
 * Checks that the unit's Control API is reachable without creating a
 * conversation or sending the API key. Used by the home page to degrade
 * gracefully when the unit is down.
 */
export async function isAvailable(baseUrl: string): Promise<boolean> {
  try {
    const response = await fetch(baseUrl + '/api/v1/version', {
      method: 'GET',
      headers: { Accept: 'application/json' },
      redirect: 'manual',
      signal: AbortSignal.timeout(4000),
    });
    await response.body?.cancel();
    return response.ok;
  } catch {
    console.error(JSON.stringify({ event: 'allerac_availability_failed' }));
    return false;
  }
}
