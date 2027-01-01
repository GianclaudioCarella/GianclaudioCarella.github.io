// Shared chat client for the full-page chat at /chat/.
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
const MESSAGES_KEY = 'site-chat-messages';
const INTERRUPTED_TEXT = 'This reply was interrupted. Please send your message again.';

type MessageKind = 'user' | 'assistant' | 'status';
interface StoredMessage {
  kind: MessageKind;
  text: string;
}
interface StoredChat {
  messages: StoredMessage[];
  retryMessage?: string;
}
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

function isKind(value: unknown): value is MessageKind {
  return value === 'user' || value === 'assistant' || value === 'status';
}

function readStoredChat(): StoredChat {
  try {
    const value = JSON.parse(sessionStorage.getItem(MESSAGES_KEY) ?? 'null') as StoredChat | null;
    if (!value || !Array.isArray(value.messages)) return { messages: [] };
    return {
      messages: value.messages.filter((m) => m && isKind(m.kind) && typeof m.text === 'string'),
      retryMessage: typeof value.retryMessage === 'string' ? value.retryMessage : undefined,
    };
  } catch {
    return { messages: [] };
  }
}

function renderMessage(root: HTMLElement, kind: MessageKind, text: string): HTMLElement {
  const log = root.querySelector<HTMLElement>('[data-chat-log]')!;
  const template = root.querySelector<HTMLTemplateElement>('[data-chat-avatar]');
  const element = document.createElement('div');
  element.className = 'site-chat-msg site-chat-msg-' + kind;
  element.dataset.kind = kind;
  if (kind !== 'user' && template) element.appendChild(template.content.cloneNode(true));
  const content = document.createElement('p');
  content.className = 'site-chat-text';
  content.textContent = text;
  element.appendChild(content);
  log.appendChild(element);
  log.scrollTop = log.scrollHeight;
  return element;
}

/** Shows the saved conversation, even when the chat cannot send new messages. */
export function restoreSiteChat(root: HTMLElement): void {
  if (root.dataset.chatRestored) return;
  root.dataset.chatRestored = '1';
  const stored = readStoredChat();
  stored.messages.forEach((message, index) => {
    const interrupted =
      message.kind === 'status' && (message.text === 'Thinking…' || message.text === BUSY_TEXT);
    const element = renderMessage(
      root,
      message.kind,
      interrupted ? INTERRUPTED_TEXT : message.text,
    );
    if (stored.retryMessage && index === stored.messages.length - 1) {
      element.dataset.retryStatus = '1';
    }
  });
  root.toggleAttribute('data-chat-has-messages', stored.messages.length > 0);
}

export function mountSiteChat(root: HTMLElement): { send: (message: string) => void } {
  if (root.dataset.chatMounted) return { send: () => {} };
  root.dataset.chatMounted = '1';

  const panel = root.querySelector<HTMLElement>('[data-chat-panel]')!;
  const log = root.querySelector<HTMLElement>('[data-chat-log]')!;
  const form = root.querySelector<HTMLFormElement>('[data-chat-form]')!;
  const input = root.querySelector<HTMLInputElement>('[data-chat-input]')!;
  const sendButton = root.querySelector<HTMLButtonElement>('[data-chat-send]')!;
  const turnstileMount = root.querySelector<HTMLElement>('[data-chat-turnstile]')!;
  const retryButton = root.querySelector<HTMLButtonElement>('[data-chat-retry]')!;
  const newChatButton = root.querySelector<HTMLButtonElement>('[data-chat-new]')!;
  const siteKey = root.dataset.turnstileSiteKey ?? '';

  let conversationId = readConversationId();
  let sending = false;
  let widgetId: string | undefined;
  let pendingToken:
    { resolve: (token: string) => void; reject: (error: Error) => void } | undefined;
  let retryMessage: string | undefined = readStoredChat().retryMessage;

  restoreSiteChat(root);
  let exhaustedStatus: HTMLElement | undefined =
    log.querySelector<HTMLElement>('[data-retry-status]') ?? undefined;
  retryButton.hidden = !retryMessage;

  const save = () => {
    const messages: StoredMessage[] = [...log.children].flatMap((child) => {
      const element = child as HTMLElement;
      const kind = element.dataset.kind;
      const content = element.querySelector('.site-chat-text');
      return isKind(kind) && content ? [{ kind, text: content.textContent ?? '' }] : [];
    });
    root.toggleAttribute('data-chat-has-messages', messages.length > 0);
    try {
      if (messages.length === 0) sessionStorage.removeItem(MESSAGES_KEY);
      else sessionStorage.setItem(MESSAGES_KEY, JSON.stringify({ messages, retryMessage }));
    } catch {
      // Storage blocked: the conversation just won't survive a reload.
    }
  };

  const addMessage = (kind: MessageKind, text: string): HTMLElement => {
    const element = renderMessage(root, kind, text);
    save();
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

  const deliver = async (message: string, manual: boolean) => {
    if (!message || sending) return;
    sending = true;
    newChatButton.disabled = true;
    sendButton.disabled = true;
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
      save();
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
      } else if (result.data.error === 'upstream_error' || result.data.error === 'chat_disabled') {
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
        status.remove();
        notifyOffline();
      }
    } finally {
      sending = false;
      newChatButton.disabled = false;
      save();
      sendButton.disabled = false;
      // Retries can take a while: don't pull focus back if the visitor moved elsewhere.
      const active = document.activeElement;
      if (
        !panel.hidden &&
        (active === document.body ||
          active === null ||
          (panel.contains(active) && active !== input))
      ) {
        input.focus({ preventScroll: true });
      }
    }
  };

  const notifyOffline = () => {
    root.dispatchEvent(new CustomEvent('site-chat:unavailable', { bubbles: true }));
  };

  const submit = async () => {
    await deliver(input.value.trim(), false);
  };

  retryButton.addEventListener('click', () => {
    if (retryMessage && !sending) void deliver(retryMessage, true);
  });

  newChatButton.addEventListener('click', () => {
    if (sending) return;
    conversationId = undefined;
    writeConversationId(undefined);
    retryMessage = undefined;
    exhaustedStatus = undefined;
    retryButton.hidden = true;
    log.replaceChildren();
    input.value = '';
    save();
    input.focus({ preventScroll: true });
  });

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void submit();
  });
  input.addEventListener('focus', () => {
    // Warm up Turnstile only when the visitor starts using the chat.
    ensureWidget().catch(() => undefined);
  });
  form.addEventListener('keydown', (event) => {
    if (event.target === input && event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      void submit();
    }
  });

  return { send: (message: string) => void deliver(message, false) };
}

/** Clears the saved conversation and its visible messages, also while the chat is offline. */
export function clearSavedChat(root: HTMLElement): void {
  writeConversationId(undefined);
  try {
    sessionStorage.removeItem(MESSAGES_KEY);
  } catch {
    // Storage blocked: nothing was saved.
  }
  root.querySelector('[data-chat-log]')?.replaceChildren();
  root.removeAttribute('data-chat-has-messages');
}
