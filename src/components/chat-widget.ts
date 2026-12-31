// Chat widget behaviour, loaded on demand by SiteChat.astro on the first click.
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
}

const STORAGE_KEY = 'site-chat-conversation';
const TURNSTILE_SRC = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
const TURNSTILE_TIMEOUT_MS = 30_000;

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

  const launcher = root.querySelector<HTMLButtonElement>('[data-chat-launcher]')!;
  const panel = root.querySelector<HTMLElement>('[data-chat-panel]')!;
  const closeButton = root.querySelector<HTMLButtonElement>('[data-chat-close]')!;
  const log = root.querySelector<HTMLElement>('[data-chat-log]')!;
  const form = root.querySelector<HTMLFormElement>('[data-chat-form]')!;
  const input = root.querySelector<HTMLTextAreaElement>('[data-chat-input]')!;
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
    return { ok: response.ok, status: response.status, data };
  };

  const errorText = (code: string | undefined, status: number): string => {
    if (code === 'rate_limited' || status === 429) {
      return 'Too many messages in a short time. Please wait a minute and try again.';
    }
    if (code === 'turnstile_failed') {
      return 'The verification check did not pass. Please try again.';
    }
    return 'Sorry, the assistant is unavailable right now. Please try again later.';
  };

  const submit = async () => {
    const message = input.value.trim();
    if (!message || sending) return;
    sending = true;
    sendButton.disabled = true;
    addMessage('user', message);
    input.value = '';
    const status = addMessage('status', 'Thinking…');

    try {
      let token = await getToken();
      let result = await post(message, token, conversationId);

      // The conversation hit the unit's message cap: start a new one and resend,
      // without bothering the visitor. Turnstile tokens are single-use, so get a new one.
      if (!result.ok && result.data.error === 'conversation_limit_reached') {
        conversationId = undefined;
        writeConversationId(undefined);
        token = await getToken();
        result = await post(message, token, undefined);
      }

      if (result.ok && typeof result.data.reply === 'string') {
        conversationId = result.data.conversationId ?? conversationId;
        writeConversationId(conversationId);
        status.remove();
        addMessage('assistant', result.data.reply);
      } else {
        status.remove();
        addMessage('status', errorText(result.data.error, result.status));
      }
    } catch {
      status.remove();
      addMessage('status', errorText(undefined, 0));
    } finally {
      sending = false;
      sendButton.disabled = false;
      input.focus();
    }
  };

  const open = () => {
    panel.hidden = false;
    launcher.setAttribute('aria-expanded', 'true');
    input.focus();
    // Warm up Turnstile so the first message isn't slowed down by the script load.
    ensureWidget().catch(() => undefined);
  };

  const close = () => {
    panel.hidden = true;
    launcher.setAttribute('aria-expanded', 'false');
    launcher.focus();
  };

  launcher.addEventListener('click', () => (panel.hidden ? open() : close()));
  closeButton.addEventListener('click', close);
  panel.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.stopPropagation();
      close();
    }
  });
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void submit();
  });
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      void submit();
    }
  });

  if (options.open) open();
}
