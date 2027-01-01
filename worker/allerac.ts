// Allerac-one Control API v1 client.
//
// The conversation, message and error shapes below were reported by the Allerac
// side and are pending end-to-end confirmation. All assumptions live in this file.

export interface AlleracConfig {
  baseUrl: string;
  apiKey: string;
}

export type BusyCode = 'concurrency_limited' | 'upstream_rate_limited' | 'service_unavailable';

type AlleracFailure =
  | {
      ok: false;
      code:
        | 'conversation_limit_reached'
        | 'conversation_not_found'
        | 'assistant_unavailable'
        | 'invalid_message'
        | 'upstream_error';
    }
  | {
      ok: false;
      code: BusyCode;
      conversationId?: string;
      retryAfter?: string;
      retryAfterSeconds?: number;
    };

export function isBusyFailure(result: {
  ok: boolean;
  code?: string;
}): result is Extract<AlleracFailure, { code: BusyCode }> {
  return (
    !result.ok &&
    (result.code === 'concurrency_limited' ||
      result.code === 'upstream_rate_limited' ||
      result.code === 'service_unavailable')
  );
}

export type AlleracResult = { ok: true; conversationId: string; reply: string } | AlleracFailure;

const UPSTREAM_TIMEOUT_MS = 60_000;
const CONVERSATION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

export function isConversationId(value: unknown): value is string {
  return typeof value === 'string' && CONVERSATION_ID_PATTERN.test(value);
}

// ---------------------------------------------------------------------------
// Response parsing. Documented envelope:
//   create:  201 {"data": {"conversation": {"id": "...", "domainSlug": "career", ...}}}
//   message: 201 {"data": {"message": {"role": "assistant", "content": "..."}, ...}}
//            (also when the agent is paused or the budget has run out)
//   error:   {"error": {"code": "...", "message": "...", "details": {"retryAfterSeconds": 5}}}
//            or {"error": "service_unavailable", "message": "..."}
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** Returns the conversation id from a create-conversation response, or null. */
export function parseConversationId(payload: unknown): string | null {
  if (!isRecord(payload)) return null;
  const data = payload.data;
  if (!isRecord(data) || !isRecord(data.conversation)) return null;
  const id = data.conversation.id;
  return isConversationId(id) ? id : null;
}

/**
 * Returns the assistant reply text from a send-message response, or null.
 * Both reported 201 shapes put the reply in data.message.content. Until the
 * end-to-end check, this also accepts several close variants.
 */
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

/** Returns the upstream error code from either an object or a string error. */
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

function secondsFromHeader(value: string): number | undefined {
  if (/^\d+(\.\d+)?$/.test(value)) return Number(value);
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, Math.ceil((date - Date.now()) / 1000));
}

function retryDelay(
  response: Response,
  payload: unknown,
): { retryAfter: string; retryAfterSeconds?: number } | undefined {
  const error = isRecord(payload) && isRecord(payload.error) ? payload.error : null;
  const details = error && isRecord(error.details) ? error.details : null;
  const seconds = details?.retryAfterSeconds;
  if (typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 0) {
    return { retryAfter: String(Math.ceil(seconds)), retryAfterSeconds: seconds };
  }
  const header = response.headers.get('Retry-After')?.trim();
  if (!header) return undefined;
  const fromHeader = secondsFromHeader(header);
  if (fromHeader === undefined || !Number.isFinite(fromHeader)) return undefined;
  return { retryAfter: String(Math.ceil(fromHeader)), retryAfterSeconds: fromHeader };
}

/** Errors are identified by their code, whatever the HTTP status. */
function upstreamFailure(
  response: Response,
  payload: unknown,
  endpoint: 'create' | 'message',
): AlleracFailure | null {
  const code = parseErrorCode(payload);
  if (code === 'conversation_limit_reached') return { ok: false, code };
  if (code === 'not_found' && endpoint === 'message') {
    return { ok: false, code: 'conversation_not_found' };
  }
  if (code === 'spend_limit_exceeded') return { ok: false, code: 'assistant_unavailable' };
  if (code === 'invalid_request' || code === 'validation_error') {
    return { ok: false, code: 'invalid_message' };
  }
  if (code === 'concurrency_limited' || code === 'rate_limited' || code === 'service_unavailable') {
    // The unit's rate limit is not the site's own per-IP limit (429 rate_limited).
    const busyCode: BusyCode = code === 'rate_limited' ? 'upstream_rate_limited' : code;
    return { ok: false, code: busyCode, ...retryDelay(response, payload) };
  }
  return response.ok ? null : { ok: false, code: 'upstream_error' };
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
    body: JSON.stringify({ title, domainSlug: 'career' }),
    signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
  });
  const payload = await readJson(response);
  const failure = upstreamFailure(response, payload, 'create');
  if (failure) {
    console.error(
      JSON.stringify({
        event: 'allerac_create_failed',
        status: response.status,
        code: parseErrorCode(payload),
      }),
    );
    return failure;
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

    const failure = upstreamFailure(response, payload, 'message');
    if (failure) {
      console.error(
        JSON.stringify({
          event: 'allerac_message_failed',
          status: response.status,
          code: parseErrorCode(payload),
        }),
      );
      if (isBusyFailure(failure)) {
        // Reuse the conversation already created for this message when retrying.
        return { ...failure, conversationId: activeId };
      }
      return failure;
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
