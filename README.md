# Shopify → Discord order notifications

Posts a message to a Discord channel every time an order comes in on your
Shopify store.

Orders placed through the **Shop app** are ordinary Shopify orders, so they
arrive on the same webhook — the message labels the sales channel so you can
tell them apart at a glance.

```
┌─────────────────────────────────────────┐
│ Order paid #1042                        │
│                                         │
│ Total      Items     Channel            │
│ $128.50    3         Shop app           │
│                                         │
│ Customer                                │
│ Test Customer · test@example.com (3 orders)
│                                         │
│ Products                                │
│ • 2 × Tactical Cap – Black — $34.00     │
│ • 1 × Field Notebook — $60.50           │
│                                         │
│ my-store.myshopify.com                  │
└─────────────────────────────────────────┘
```

## How it works

Shopify fires a webhook at your server when an order is paid. The server checks
the request really came from Shopify, formats it, and posts it to a Discord
webhook URL.

```
Shopify ──(signed webhook)──► this app ──(HTTPS POST)──► Discord channel
```

There is no Discord bot user, no gateway connection and no dependencies — just
the Node standard library. That means nothing to `npm install`, no token to
keep alive, and no bot that can go offline. The tradeoff is that the app can
only post messages, not read them or respond to commands. If you later want
slash commands (`/sales today`), that needs a real bot; the formatting and
webhook-handling code here carries straight over.

## Setup

### 1. Create the Discord webhook

In Discord: **Server Settings → Integrations → Webhooks → New Webhook**. Pick
the channel, name it something like `Shopify`, then **Copy Webhook URL**.

You need Manage Webhooks permission on the server, so do this on a server you
own or ask an admin.

### 2. Configure the app

```bash
cp .env.example .env
```

Fill in `DISCORD_WEBHOOK_URL` and `SHOPIFY_WEBHOOK_SECRET` (see step 3 for the
secret). Everything else has a working default.

### 3. Get the Shopify secret and register the webhook

Two ways, pick one.

**A. Shopify admin (fastest, no code)**

1. **Settings → Notifications → Webhooks → Create webhook**
2. Event: `Order payment`, format: JSON, URL: `https://your-app.example.com/webhooks/shopify`
3. Copy the signing secret shown on that page into `SHOPIFY_WEBHOOK_SECRET`.

**B. Custom app (better if you want this reproducible)**

1. **Settings → Apps and sales channels → Develop apps → Create an app**
2. Configure Admin API scopes: `read_orders`
3. Install it, then copy the **API secret key** into `SHOPIFY_WEBHOOK_SECRET`
   and the **Admin API access token** into `SHOPIFY_ADMIN_TOKEN`
4. Set `PUBLIC_URL` in `.env`, then:

```bash
npm run register-webhooks   # subscribe
npm run list-webhooks       # confirm what is registered
```

### 4. Run it

```bash
npm start
```

Shopify only delivers to **public HTTPS** URLs, so for local testing put a
tunnel in front of it:

```bash
npx untun@latest tunnel http://localhost:3000    # or: cloudflared / ngrok
```

Use the tunnel's https URL as the webhook URL.

### 5. Test without making a real purchase

With the app running:

```bash
npm run send-test
```

That posts a correctly signed fake order and you should see it in Discord
within a second. To test the real path end to end, place a live order using
Shopify's [Bogus Gateway](https://help.shopify.com/en/manual/payments/shopify-payments/testing-shopify-payments)
test card, or use **Send test notification** on the Shopify webhook page.

## Deploying

The app is a single stateless HTTP service on `$PORT` with a `/health`
endpoint, so anything that runs a container or a Node process works — Railway,
Render, Fly.io, Heroku, or a VPS behind nginx.

```bash
docker build -t shopify-discord .
docker run -p 3000:3000 --env-file .env shopify-discord
```

Set the environment variables in your host's dashboard rather than shipping a
`.env` file. Whatever you pick must have a stable public HTTPS URL — Shopify
disables a webhook subscription after repeated delivery failures, so a service
that cold-starts slowly can quietly cost you notifications.

## Configuration

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `DISCORD_WEBHOOK_URL` | yes | — | Where messages are posted |
| `SHOPIFY_WEBHOOK_SECRET` | yes | — | Verifies webhooks are really from Shopify |
| `PORT` | no | `3000` | Listen port |
| `WEBHOOK_PATH` | no | `/webhooks/shopify` | Path Shopify posts to |
| `SHOPIFY_STORE_DOMAIN` | no | — | Locks to one shop; adds admin links |
| `SHOW_CUSTOMER` | no | `true` | Include customer name/email/city |
| `MAX_LINE_ITEMS` | no | `10` | Products listed before collapsing |
| `DISCORD_MENTION_ROLE_ID` | no | — | Role to ping on each order |
| `SHOPIFY_TOPICS` | no | `orders/paid` | Topics `register-webhooks` subscribes to |
| `PUBLIC_URL` | no | — | Used by `register-webhooks` |
| `SHOPIFY_ADMIN_TOKEN` | no | — | Used by `register-webhooks` |

### Which topic should I subscribe to?

- `orders/paid` — fires when payment clears. The right default for "we made a
  sale" notifications.
- `orders/create` — fires the instant the order is placed, before payment is
  captured. Louder, and includes orders that may still fail payment.

Subscribing to both gives you two messages per order. `orders/cancelled`,
`orders/fulfilled` and `refunds/create` are also formatted (with their own
colours) if you want them.

## Security notes

- Every request is verified with an HMAC-SHA256 signature over the raw request
  body, compared in constant time. Unsigned requests get a 401 and never reach
  Discord — without this, anyone who learns your URL could post fake orders.
- If `SHOPIFY_STORE_DOMAIN` is set, deliveries claiming to be from any other
  shop are rejected.
- Messages set `allowed_mentions` so a crafted order note can never `@everyone`.
- Retried deliveries are de-duplicated by webhook ID for an hour, so a slow
  response doesn't produce duplicate messages.
- Order data includes customer names and email addresses. Post it to a private
  staff channel, or set `SHOW_CUSTOMER=false`.
- Treat both the Discord webhook URL and the Shopify secret as passwords —
  `.env` is gitignored, keep it that way.

## Development

```bash
npm test        # 22 tests, no network required
npm run dev     # restarts on file changes
```

| File | Responsibility |
| --- | --- |
| `src/index.js` | Startup, config validation, graceful shutdown |
| `src/server.js` | HTTP handling, signature check, dedupe, 200-then-deliver |
| `src/shopify.js` | HMAC verification and the dedupe cache |
| `src/format.js` | Shopify order → Discord embed |
| `src/discord.js` | Delivery with rate-limit and 5xx retries |
| `scripts/register-webhooks.js` | Subscribe/list webhooks via the Admin API |
| `scripts/send-test-order.js` | Fire a signed fake order at a running app |

The server answers Shopify with `200` *before* posting to Discord. Shopify
retries anything that doesn't respond within 5 seconds, and Discord can be
slower than that.
