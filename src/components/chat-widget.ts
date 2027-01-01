// Chat widget behaviour for the inline and floating variants of SiteChat.astro.
// Talks only to this site's own /api/chat proxy; never sees the Allerac key.

interface TurnstileApi {
  render(
    container: HTMLElement,
    options: {
      sitekey: string;
      action?: string;
      appearance?: 'always' | 'execute' | 'interaction-only';
      execution?: 'render' | 'execute';
      callback?: (token: string) => void;
      'error-callback'?: () => void;
      'expired-callback'?: () => void;
    },
  ): string;
  execute(widgetId: string): void;
  reset(widgetId: string): void;
}

declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

interface ChatResponse {
  conversationId?: string;
  reply?: string;
  error?: string;
  retryAfterSeconds?: number;
}

/** The unit is busy, temporarily unavailable or at its own rate limit; not the site's per-IP limit. */
function isBusyError(code: string | undefined): boolean {
  return (
    code === 'concurrency_limited' ||
    code === 'upstream_rate_limited' ||
    code === 'service_unavailable'
  );
}

const STORAGE_KEY = 'site-chat-conversation';
const TURNSTILE_SRC = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
const TURNSTILE_TIMEOUT_MS = 30_000;
// Three automatic retries over 23 seconds.
const BUSY_RETRY_DELAYS_MS = [4000, 7000, 12_000];
const MAX_BUSY_WAIT_MS = 30_000;
const BUSY_TEXT =
  "The assistant is chatting with other visitors right now. Hang on, I'll try again in a few seconds…";

/** Parses Retry-After as seconds or an HTTP date. */
function retryAfterMs(value: string | null): number {
  if (!value) return 0;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
  const date = Date.parse(trimmed);
  return Number.isNaN(date) ? 0 : Math.max(0, date - Date.now());
}

let turnstileLoader: Promise<TurnstileApi> | undefined;

function loadTurnstile(): Promise<TurnstileApi> {
  if (window.turnstile) return Promise.resolve(window.turnstile);
  turnstileLoader ??= new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = TURNSTILE_SRC;
    script.async = true;
    script.addEventListener('load', () =>
      window.turnstile ? resolve(window.turnstile) : reject(new Error('turnstile unavailable')),
    );
    script.addEventListener('error', () => reject(new Error('turnstile failed to load')));
    document.head.appendChild(script);
  });
  return turnstileLoader;
}

function readConversationId(): string | undefined {
  try {
    return sessionStorage.getItem(STORAGE_KEY) ?? undefined;
  } catch {
    return undefined;
  }
}

function writeConversationId(id: string | undefined): void {
  try {
    if (id) sessionStorage.setItem(STORAGE_KEY, id);
    else sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    // Storage blocked: the conversation just won't survive a reload.
  }
}

function pageLocale(): string {
  return (document.documentElement.lang || 'en').slice(0, 2).toLowerCase();
}

export function mountSiteChat(root: HTMLElement, options: { open?: boolean } = {}): void {
  if (root.dataset.chatMounted) return;
  root.dataset.chatMounted = '1';

  const inline = root.dataset.chatVariant === 'inline';
  const launcher = root.querySelector<HTMLButtonElement>('[data-chat-launcher]');
  const panel = root.querySelector<HTMLElement>('[data-chat-panel]')!;
  const closeButton = root.querySelector<HTMLButtonElement>('[data-chat-close]');
  const suggestions = [...root.querySelectorAll<HTMLButtonElement>('[data-chat-suggestion]')];
  const log = root.querySelector<HTMLElement>('[data-chat-log]')!;
  const form = root.querySelector<HTMLFormElement>('[data-chat-form]')!;
  const input = root.querySelector<HTMLTextAreaElement | HTMLInputElement>('[data-chat-input]')!;
  const sendButton = root.querySelector<HTMLButtonElement>('[data-chat-send]')!;
  const turnstileMount = root.querySelector<HTMLElement>('[data-chat-turnstile]')!;
  const siteKey = root.dataset.turnstileSiteKey ?? '';

  let conversationId = readConversationId();
  let sending = false;
  let widgetId: string | undefined;
  let pendingToken:
    { resolve: (token: string) => void; reject: (error: Error) => void } | undefined;

  const addMessage = (kind: 'user' | 'assistant' | 'status', text: string): HTMLElement => {
    const element = document.createElement('p');
    element.className = `site-chat-msg site-chat-msg-${kind}`;
    element.textContent = text;
    log.appendChild(element);
    log.scrollTop = log.scrollHeight;
    return element;
  };

  const settleToken = (token?: string) => {
    if (!pendingToken) return;
    const pending = pendingToken;
    pendingToken = undefined;
    if (token) pending.resolve(token);
    else pending.reject(new Error('turnstile failed'));
  };

  const ensureWidget = async (): Promise<TurnstileApi> => {
    const turnstile = await loadTurnstile();
    widgetId ??= turnstile.render(turnstileMount, {
      sitekey: siteKey,
      action: 'chat',
      appearance: 'interaction-only',
      execution: 'execute',
      callback: (token) => settleToken(token),
      'error-callback': () => settleToken(),
      'expired-callback': () => settleToken(),
    });
    return turnstile;
  };

  /** Runs a Turnstile challenge for this message and returns a fresh single-use token. */
  const getToken = async (): Promise<string> => {
    const turnstile = await ensureWidget();
    turnstile.reset(widgetId!);
    return new Promise<string>((resolve, reject) => {
      const timer = window.setTimeout(() => settleToken(), TURNSTILE_TIMEOUT_MS);
      pendingToken = {
        resolve: (token) => {
          window.clearTimeout(timer);
          resolve(token);
        },
        reject: (error) => {
          window.clearTimeout(timer);
          reject(error);
        },
      };
      turnstile.execute(widgetId!);
    });
  };

  const post = async (message: string, token: string, id: string | undefined) => {
    const response = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        message,
        conversationId: id,
        turnstileToken: token,
        locale: pageLocale(),
      }),
    });
    let data: ChatResponse = {};
    try {
      data = (await response.json()) as ChatResponse;
    } catch {
      // Non-JSON error page: treated as a generic failure below.
    }
    return {
      ok: response.ok,
      status: response.status,
      data,
      retryAfter: response.headers.get('Retry-After'),
    };
  };

  const errorText = (code: string | undefined, status: number): string => {
    if (code === 'rate_limited' || (code === undefined && status === 429)) {
      return 'Too many messages in a short time. Please wait a minute and try again.';
    }
    if (code === 'assistant_unavailable') {
      return 'The assistant is unavailable right now. Please try again later.';
    }
    if (code === 'invalid_message') {
      return 'Sorry, the assistant could not process that message. Please shorten it or rephrase it and try again.';
    }
    if (code === 'turnstile_failed') {
      return 'The verification check did not pass. Please try again.';
    }
    return 'Sorry, the assistant is unavailable right now. Please try again later.';
  };

  const retryButton = root.querySelector<HTMLButtonElement>('[data-chat-retry]')!;
  let retryMessage: string | undefined;
  let exhaustedStatus: HTMLElement | undefined;

  const deliver = async (message: string, manual: boolean) => {
    if (!message || sending) return;
    sending = true;
    sendButton.disabled = true;
    suggestions.forEach((button) => (button.disabled = true));
    const storedConversation = readConversationId();
    if (storedConversation) conversationId = storedConversation;
    retryButton.hidden = true;
    retryMessage = undefined;
    exhaustedStatus?.remove();
    exhaustedStatus = undefined;

    if (!manual) {
      addMessage('user', message);
      input.value = '';
    }
    let status = addMessage('status', 'Thinking…');
    let currentStatus = 'Thinking…';

    // The log announces added nodes, so replace the status element when it changes.
    const setStatus = (text: string) => {
      if (text === currentStatus) return;
      status.remove();
      status = addMessage('status', text);
      currentStatus = text;
    };

    let finalStatusHandled = false;
    try {
      // Turnstile tokens are single-use: every attempt gets a fresh one.
      const attempt = async () => post(message, await getToken(), conversationId);
      let retries = 0;
      let startedNewConversation = false;
      let result = await attempt();

      while (!result.ok) {
        // The conversation hit the unit's message cap or no longer exists: start a
        // new one and resend once, without bothering the visitor.
        if (
          (result.data.error === 'conversation_limit_reached' ||
            result.data.error === 'conversation_not_found') &&
          !startedNewConversation
        ) {
          startedNewConversation = true;
          conversationId = undefined;
          writeConversationId(undefined);
          result = await attempt();
          continue;
        }

        if (isBusyError(result.data.error)) {
          if (result.data.conversationId) {
            conversationId = result.data.conversationId;
            writeConversationId(conversationId);
          }
          const backoff = BUSY_RETRY_DELAYS_MS[retries];
          const seconds = result.data.retryAfterSeconds;
          const requested =
            typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 0
              ? seconds * 1000
              : retryAfterMs(result.retryAfter);
          const delay = Math.max(backoff ?? 0, requested);
          if (backoff === undefined || delay > MAX_BUSY_WAIT_MS) break;
          retries += 1;
          setStatus(BUSY_TEXT);
          await new Promise<void>((resolve) => window.setTimeout(resolve, delay));
          result = await attempt();
          continue;
        }
        break;
      }

      if (result.ok && typeof result.data.reply === 'string') {
        conversationId = result.data.conversationId ?? conversationId;
        writeConversationId(conversationId);
        status.remove();
        addMessage('assistant', result.data.reply);
        finalStatusHandled = true;
      } else if (!result.ok && isBusyError(result.data.error)) {
        setStatus('Still busy — please try again in a couple of minutes.');
        exhaustedStatus = status;
        retryMessage = message;
        retryButton.hidden = false;
        finalStatusHandled = true;
      } else if (
        inline &&
        (result.data.error === 'upstream_error' || result.data.error === 'chat_disabled')
      ) {
        status.remove();
        notifyOffline();
        finalStatusHandled = true;
      } else {
        // Give the visitor their message back so they can edit it, unless they
        // have already started typing another one.
        if (result.data.error === 'invalid_message' && input.value === '') {
          input.value = message;
        }
        setStatus(errorText(result.data.error, result.status));
        finalStatusHandled = true;
      }
    } catch {
      if (!finalStatusHandled) {
        if (inline) {
          status.remove();
          notifyOffline();
        } else {
          setStatus(errorText(undefined, 0));
        }
      }
    } finally {
      sending = false;
      sendButton.disabled = false;
      suggestions.forEach((button) => (button.disabled = false));
      // Retries can take a while: don't pull focus back if the visitor moved elsewhere.
      const active = document.activeElement;
      if (
        !panel.hidden &&
        (active === document.body ||
          active === null ||
          (panel.contains(active) && active !== input))
      ) {
        input.focus({ preventScroll: inline });
      }
    }
  };

  const notifyOffline = () => {
    root.dispatchEvent(new CustomEvent('site-chat:unavailable', { bubbles: true }));
  };

  const submit = async () => {
    await deliver(input.value.trim(), false);
  };

  suggestions.forEach((button) => {
    button.addEventListener('click', () => {
      const question = button.dataset.chatSuggestion;
      if (!question || sending) return;
      const draft = input.value;
      const delivered = deliver(question, false);
      input.value = draft;
      if (inline) input.focus({ preventScroll: true });
      void delivered;
    });
  });

  retryButton.addEventListener('click', () => {
    if (retryMessage && !sending) void deliver(retryMessage, true);
  });

  const open = () => {
    panel.hidden = false;
    launcher?.setAttribute('aria-expanded', 'true');
    input.focus();
    // Warm up Turnstile so the first message isn't slowed down by the script load.
    ensureWidget().catch(() => undefined);
  };

  const close = () => {
    panel.hidden = true;
    launcher?.setAttribute('aria-expanded', 'false');
    launcher?.focus();
  };

  if (!inline) {
    launcher?.addEventListener('click', () => (panel.hidden ? open() : close()));
    closeButton?.addEventListener('click', close);
    panel.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        close();
      }
    });
  }
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void submit();
  });
  input.addEventListener('focus', () => {
    // Warm up Turnstile only when the visitor starts using the inline chat.
    if (inline) ensureWidget().catch(() => undefined);
  });
  form.addEventListener('keydown', (event) => {
    if (event.target === input && event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      void submit();
    }
  });

  if (options.open && !inline) open();
}
