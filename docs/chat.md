# Site chat assistant

A chat form at the top of the home page and a floating "Ask my AI" link on every other page lead to the full-page chat at `/chat/`, where visitors ask an AI assistant about
Gianclaudio's work. The assistant talks about Gianclaudio in the third person and
runs on the Allerac-one unit at https://career.allerac.ai. It follows the pattern
in Allerac/allerac-one `docs/domains/expose-agent-to-website.md` (the
allerac-web side).

The chat is **off by default**. Until it is configured, the chat stays hidden.
The home page then shows a short introduction with links to Works and About,
followed by the same introduction and featured works.

## How it works

```
Visitor (browser)
   |  POST /api/chat   { message, conversationId?, turnstileToken, locale }
   v
Worker gianclaudiocarella-site (worker/index.ts)
   - only /api/* reaches the Worker (assets.run_worker_first)
   - Origin must be https://gianclaudiocarella.com (or www)
   - per-IP rate limit, 12 requests per minute
   - Turnstile token checked with siteverify
   - adds Authorization: Bearer <ALLERAC_API_KEY>
   |  POST /api/v1/conversations              (only when no conversationId)
   |    { title, domainSlug: "career" }
   |  POST /api/v1/conversations/:id/messages
   v
career.allerac.ai — Control API v1
```

- `GET /api/chat/config` tells the widget whether the chat is enabled and
  returns the public Turnstile site key. The home page adds `?availability=1`,
  which also checks the unit's public `GET /api/v1/version` endpoint (without
  sending the API key). If the unit is unreachable, the inline chat is hidden
  and the home page shows a friendly offline line.
- `POST /api/chat` returns `{ conversationId, reply }` or `{ error }`.
  Errors: `chat_disabled` (404), `forbidden_origin` (403),
  `rate_limited` (429), `turnstile_failed` (403), `invalid_message` /
  `invalid_json` / `invalid_conversation` (400),
  `conversation_limit_reached` / `conversation_not_found` (409),
  `concurrency_limited`, `upstream_rate_limited`, `service_unavailable` and
  `assistant_unavailable` (503), `upstream_error` (502).
- The Worker never sends `model` or `provider`; the unit picks its model.
- Creating a conversation always sends `domainSlug: "career"`. The unit answers
  201 with the conversation in `data.conversation`, and the Worker reads
  `data.conversation.id`.
- Sending a message returns 201, and the widget shows `data.message.content`.
  This also applies when the unit is paused or its budget has run out. This shape
  was reported by the Allerac side and is pending end-to-end confirmation.
- The Worker identifies errors by the unit's `error.code`, or by `error` itself
  when it is a string, regardless of the HTTP status. It never forwards the
  unit's error message or details to the visitor.
- When the unit answers `conversation_limit_reached` (403), or `not_found`
  (404) because the conversation no longer exists, the widget starts a new
  conversation and resends the same message once without showing an error.
- When the unit answers `spend_limit_exceeded` (429), the widget says the
  assistant is unavailable and does not retry automatically. When the unit
  answers `invalid_request` or `validation_error` (400), the widget asks the
  visitor to shorten or rephrase the message and does not retry.
- When the unit returns `concurrency_limited` or `rate_limited` (429), or the
  temporary `service_unavailable` (503, with `error` as a string), either
  while creating a conversation or while sending a message, the Worker answers
  503 with `concurrency_limited`, `upstream_rate_limited` or
  `service_unavailable`, respectively.
  These are separate from the site's own per-IP limit, which is 429
  `rate_limited` and is not retried automatically. The Worker forwards the wait
  from `error.details.retryAfterSeconds`, or from the `Retry-After` header if
  the body has none, in both the response body and the header. If the Worker had
  already created a conversation, its id is returned too, so retries reuse it.
  The widget tells the visitor the assistant is busy and retries the same
  message up to three times (after 4, 7 and 12 seconds, or longer if the unit
  asks for it, up to 30 seconds), with a fresh Turnstile token each time. If the
  unit is still busy, the widget offers a "Try again" button.
- Reply parsing is isolated in `parseReply` in `worker/allerac.ts` and accepts
  several close variants until the end-to-end check is complete.

## Home hero background

The home hero uses a gradient and a subtle texture in the theme's colours. To
use a photo instead, add the image to `public/` and set `homeHeroPhoto` in
`src/pages/index.astro` to its path, for example `'/images/home-background.jpg'`.
This sets the `--home-hero-photo` CSS variable and adds an overlay in the theme's
background colour so the text stays readable in light and dark mode.

## Chat page

The home hero input and suggested-question cards open `/chat/?ask=<question>`.
The chat page removes the `ask` parameter from the address and sends the
question once. The conversation id and the visible messages are kept in
`sessionStorage`, so refreshing or returning to `/chat/` continues the same
conversation. **New chat** clears both. The page is marked `noindex` and is left
out of the sitemap. If the chat is disabled or the unit is offline, the page
shows a friendly message with links to Works and About.

## Files

- `worker/index.ts`: Worker entry, routing, origin check, rate limit, Turnstile.
- `worker/allerac.ts`: Control API client and response parsing.
- `src/components/SiteChat.astro`: entry points to the chat page.
  `variant="inline"` renders the home hero form with suggested questions;
  `variant="floating"` (the default) is a floating link to `/chat/`, added by
  `BaseLayout.astro` to other pages. A small script asks `/api/chat/config` and
  reveals them only when the chat is enabled.
- `src/pages/chat.astro`: the full-page chat.
- `src/components/chat-widget.ts`: chat behaviour, used by the chat page.

## Configuration

| Name                   | Kind         | Where            | Purpose                                           |
| ---------------------- | ------------ | ---------------- | ------------------------------------------------- |
| `CHAT_ENABLED`         | var          | `wrangler.jsonc` | `"true"` turns the chat on. Default `"false"`.    |
| `TURNSTILE_SITE_KEY`   | var (public) | `wrangler.jsonc` | Turnstile site key.                               |
| `ALLERAC_BASE_URL`     | var          | `wrangler.jsonc` | `https://career.allerac.ai`.                      |
| `ALLERAC_API_KEY`      | secret       | Wrangler secret  | Named, revocable key from the unit's Publish tab. |
| `TURNSTILE_SECRET_KEY` | secret       | Wrangler secret  | Turnstile widget secret.                          |
| `CHAT_RATE_LIMITER`    | binding      | `wrangler.jsonc` | Rate Limiting binding, 12 requests / 60 s per IP. |

The chat only turns on when `CHAT_ENABLED` is `"true"` **and** the site key,
both secrets and the rate limiter are present. A half-finished setup keeps the
widget hidden.

The Rate Limiting binding is used instead of Workers KV: it needs no namespace
to be created (its `namespace_id` is just a number chosen within the account),
so there is no placeholder id that could break a deploy, and it is built for
this job. It counts per Cloudflare location, which is fine for abuse protection.

## Setup before turning the chat on

1. **Allerac side:** create the `career.allerac.ai` unit with a dedicated
   non-admin bot account, and create a named key for the site (for example
   "site production") in the unit's Publish tab.
2. **Turnstile:** in the Cloudflare dashboard, open Turnstile and add a widget
   named for the site chat, with hostnames `gianclaudiocarella.com` and
   `www.gianclaudiocarella.com`, mode Managed.
3. **Secrets:** from a checkout of this repository, with Wrangler logged in to
   the account that owns `gianclaudiocarella-site`:

   ```bash
   npx wrangler secret put ALLERAC_API_KEY
   npx wrangler secret put TURNSTILE_SECRET_KEY
   ```

   Each command asks for the value and deploys a new Worker version.

4. **Turn on:** in `wrangler.jsonc`, set `TURNSTILE_SITE_KEY` to the widget's
   site key and `CHAT_ENABLED` to `"true"`, then open a pull request.
5. **Check:** after the merge, open https://gianclaudiocarella.com, confirm the
   "Ask my AI" button appears, and ask a question.

To turn the chat off again, set `CHAT_ENABLED` back to `"false"`. To revoke
access on the Allerac side, revoke the key in the unit's Publish tab.

## Local development

Create `.dev.vars` (ignored by git) with test values:

```bash
CHAT_ENABLED=true
# Cloudflare's documented Turnstile test keys (always pass).
TURNSTILE_SITE_KEY=1x00000000000000000000AA
TURNSTILE_SECRET_KEY=1x0000000000000000000000000000000AA
ALLERAC_API_KEY=local-test-key
# Point at a mock of the Control API, or at the real unit.
ALLERAC_BASE_URL=http://127.0.0.1:8799
```

Then run `npm run build` and `npx wrangler dev`. On localhost, requests from
`http://localhost:*` and `http://127.0.0.1:*` are accepted; this never applies
on the deployed site.
