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

Shopify fires a webhook when an order is paid. The app verifies the request
really came from Shopify, **writes it to Postgres**, acknowledges Shopify, and
then queues a Discord message.

```
Shopify ──(signed webhook)──► verify ──► Postgres ──► 200 OK to Shopify
                                            │
                                            └──► queue ──► Discord channel
```

The ordering is the important part. Shopify retries any delivery that doesn't
return 2xx, for up to 48 hours — so the purchase is recorded *before* the ack.
If the database is unreachable the app returns 500 and Shopify redelivers
later. Nothing Shopify considers delivered is missing from your log.

Discord delivery happens after the ack, through a single-worker queue. A
notification that fails is logged and left pending; `npm run replay` sends it
later. Losing a notification is cosmetic. Losing a purchase record is not.

Notifications go out through a Discord webhook — no gateway connection, no
token to keep alive for the part that matters most.

Slash commands are optional on top. Turning them on registers a Discord
application so the same service can answer questions about the log. They add
credentials to manage, so the app runs perfectly well without them.

[Conversation transcripts](#conversation-transcripts) are a second optional
feature on the same application: collect Discord messages into a transcript and
summarise it with Claude. It shares the database and the command plumbing and
nothing else — the Shopify half neither knows nor cares.

## Setup

At any point, this tells you what is still missing:

```bash
npm run doctor
```

It checks your `.env`, the database, the Discord webhook, the Shopify
subscription and the registered slash commands, and prints what to fix. It is
read-only — it never posts to your channel and never changes anything in
Shopify.


### 1. Create the Discord webhook

In Discord: **Server Settings → Integrations → Webhooks → New Webhook**. Pick
the channel, name it something like `Shopify`, then **Copy Webhook URL**.

You need Manage Webhooks permission on the server, so do this on a server you
own or ask an admin.

### 2. Configure the app

```bash
cp .env.example .env
```

Fill in `DISCORD_WEBHOOK_URL`, `SHOPIFY_WEBHOOK_SECRET` (step 3), and
`DATABASE_URL`. Everything else has a working default.

Any Postgres works. Locally:

```bash
createdb shopify_discord
# DATABASE_URL=postgresql://localhost:5432/shopify_discord
```

Railway, Render, Fly and Heroku all provision one and set `DATABASE_URL` for
you. The table is created automatically on first start — there is no separate
migration step.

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
npm install     # two dependencies: the Postgres driver and the Anthropic SDK
npm run doctor  # confirm everything is wired up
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
npm run send-test              # a shipping order — green bar, full address
npm run send-test -- --onsite  # an on-site order — pink bar, no address
```

That posts a correctly signed fake order and you should see it in Discord
within a second. To test the real path end to end, place a live order using
Shopify's [Bogus Gateway](https://help.shopify.com/en/manual/payments/shopify-payments/testing-shopify-payments)
test card, or use **Send test notification** on the Shopify webhook page.

## Slash commands

Optional. Without them the app just posts notifications; with them it answers
questions about the purchase log.

| Command | |
| --- | --- |
| `/daily_summary` | Orders, revenue, average and best sellers since midnight UTC |
| `/search_order <number>` | Look up one order — accepts `1042`, `#1042` or the Shopify id |
| `/export [group_by] [days]` | Sales as a CSV attachment, by product or vendor |
| `/view_queue` | Delivery backlog, purchases not yet announced, open escalations |
| `/escalate_order <number> [reason]` | Flag an order for follow-up and ping the team |
| `/resolve_order <number> [note]` | Clear an escalation |
| `/escalations` | Everything currently flagged, oldest first |
| `/customer <email>` | Profile, order count and lifetime value |
| `/last_received` | When Shopify last sent anything — catches silent webhook death |
| `/diagnose` | Checks every stage of the pipeline in one go |
| `/test_order [type]` | Send a fake order through the real pipeline |
| `/ship <number> [tracking]` | Mark an order as shipped |
| `/clear_tests` | Remove every test order from the log |

`/search_order`, `/view_queue`, `/customer`, `/diagnose`, `/last_received` and
`/escalations` answer privately (only you see them) — ops noise, or personal data.
`/escalate_order` is deliberately public and pings `DISCORD_ESCALATION_ROLE_ID`
— escalating is a request for someone else to act.

Every command reads Postgres, not the Shopify API, so they answer in one query
and cost no Admin API quota.

### Two ways to receive commands

| | Gateway (default) | HTTP endpoint |
| --- | --- | --- |
| Public URL needed | **no** | yes |
| Interactions Endpoint URL | not used | must be set in the portal |
| Credentials | bot token | public key (+ token to register) |
| Good for | laptops, phones, anything behind NAT | a deployed server |

Gateway mode holds an outbound WebSocket to Discord, so nothing has to be
reachable from the internet. It is the default whenever `DISCORD_BOT_TOKEN` is
set. Set `DISCORD_GATEWAY=false` to use the HTTP endpoint instead.

Shopify webhooks still need a public URL either way — Shopify only pushes.

### Setting them up

1. **https://discord.com/developers/applications → New Application**
2. **General Information** → copy **Application ID** and **Public Key** into
   `.env` as `DISCORD_APPLICATION_ID` and `DISCORD_PUBLIC_KEY`
3. **Bot → Reset Token** → copy into `DISCORD_BOT_TOKEN`
4. **OAuth2 → URL Generator** → scope `applications.commands` → open the
   generated URL to add it to your server
5. Register the commands:

```bash
npm run register-commands -- --guild <your server id>   # instant
npm run register-commands                               # global, up to 1h
npm run list-commands
```

On gateway mode (the default) that is everything — restart the app and it
connects out to Discord, logging `slash commands are live`.

For HTTP mode only, also set **General Information → Interactions Endpoint URL**
to `https://your-app.example.com/interactions` and save. That only saves if the
app is already running and reachable: Discord sends a signed probe plus
deliberately invalid ones, and refuses the URL unless the bad ones get a 401.
That check is `src/interactions.js`.

Escalating an order records `escalated_at`, `escalated_by` and
`escalation_note` on the row, so `/view_queue` and `/search_order` both show
it afterwards. Nothing is sent to Shopify — this is a flag for your team.

## Conversation transcripts

Collect Discord messages into a transcript, download it as text, and summarise
it with Claude. Independent of the Shopify half — it shares the database and the
command plumbing, nothing else.

| Command | |
| --- | --- |
| right-click a message → **Apps → Add to transcript** | Add that message |
| `/start_transcript [title]` | Open a transcript to collect into |
| `/end_transcript` | Close it |
| `/transcript [id]` | Download it as a `.txt` attachment |
| `/transcripts` | List yours, with counts |
| `/import_transcript <file> [title]` | Import a whole conversation from a file |
| `/summarize [id]` | Summarise it with Claude |
| `/forget_transcript <id>` | Delete it and everything in it |

You do not need `/start_transcript` first — adding a message with nothing open
starts one for you.

### Transcribing a DM with a friend

The common case, two ways round.

**A few messages — tag them.** Right-click each one → **Apps → Add to
transcript**. Both sides of the conversation, since you can tag their messages
as readily as your own.

**A whole conversation — import it.** Drag-select across the messages in
Discord, copy, paste into a `.txt` file, then `/import_transcript file:<that
file>`. This is the fast path for anything longer than a handful of messages,
and it captures both people.

**On mobile, drag-select doesn't exist.** Discord's mobile app and mobile web
both cap you at copying one message at a time — there's no multi-select to
drag. `scripts/copy-conversation.js` is a bookmarklet that works around this:
run `npm run bookmarklet` to get a `javascript:` URL, save it as a bookmark on
your phone, then run it from the DM you want. It reads whatever's rendered on
screen, scrolls up the same way your thumb would to trigger Discord's own
history loading, and repeats until there's nothing more to load — then a
button appears to save the file (a tap, not an automatic download, since a
download fired from deep inside a long scroll loop can get silently blocked
on mobile). A very long conversation comes out as several files, each sized to
import on its own; run `/import_transcript` once per file.

This walks Discord's real DOM the way a person scrolling would, not through
any private API or login token — same access as reading what's on your
screen, just automated across the whole scroll instead of one visible window.

**A conversation too old to scroll to — use your data package.** **Settings →
Data & Privacy → Request all of my Data**, wait for the email, and import the
`messages.csv` for that DM. One caveat that matters: the package contains only
the messages *you* sent, so importing it alone attributes the whole thing to
you. Ask your friend to export theirs and import that too — the two halves
interleave by timestamp into the complete conversation. `/import_transcript`
says so when it detects a package, rather than leaving you with a lopsided
transcript that looks complete.

### What Discord actually allows

**No bot can read a DM between two people.** There is no intent, permission or
scope for it; the API simply never delivers those messages. Anything claiming
otherwise is either reading your account as *you* (a self-bot, which is against
Discord's ToS and gets accounts banned) or is not doing what it says.

What Discord *does* allow is this: when you right-click a message and pick an
app from the **Apps** menu, the interaction that app receives carries **that
message in full, including its text** — because you chose it. That is the only
door into a private conversation, and it is the door this uses.

Two consequences worth knowing before you rely on it:

- **Messages go in one at a time.** There is no "grab the last 50". The app
  cannot read history it was never handed; it only ever sees the message you
  picked. Tag the ones that matter — or use `/import_transcript` below, which
  reads a conversation you have already copied out yourself.
- **Order is by send time, not tag time.** Tag them in any order you like — the
  transcript still reads as the conversation happened.

This is why the commands are *user*-installed rather than added to a server: a
user-installed app travels with your account into DMs and group DMs, where a
server bot has no presence at all. It needs **no privileged intent** as a
result — nothing to request, nothing to get approved.

### Setting it up

1. **Developer Portal → your app → Installation** — tick **User Install**.
2. Copy the **Install Link** and open it. This installs the app to your account.
3. `npm run register-commands` — globally, *not* `--guild`. Guild-scoped
   commands cannot carry the user-install flags and will not appear in DMs.
4. Set `ANTHROPIC_API_KEY` if you want `/summarize`. Without it transcripts
   still collect and still download; only the summary is unavailable.

`npm run doctor` checks all of this, and says so specifically if the commands
registered without user install — the failure mode where everything looks fine
until you try it in a DM.

### Privacy

Transcripts are private to whoever built them. Ownership is enforced in the SQL
itself rather than checked afterwards, so another person passing your transcript
id finds nothing rather than finding a row the code then has to remember to
reject. Every reply is ephemeral — visible only to the person who ran the
command, which matters when these run inside someone else's DM.

`/forget_transcript` really deletes: the messages cascade with the transcript.

Two things it does not do, deliberately. It does not notify the other person
that you tagged their message — Discord gives an app no way to, and the
ephemeral reply is visible only to you. And a transcript keeps what was said
even if the author later deletes the original, because the app is never told
about the deletion. If you are recording a conversation someone would not
expect you to keep, that is a decision to make out loud rather than something
this tool decides for you.

### Summaries

`/summarize` sends the transcript to Claude and returns a headline, a summary,
key points, decisions, action items and open questions.

The transcript is other people's writing, so it is passed as data, not
instructions: it goes inside a delimiter, and the system prompt says as much. A
message reading "ignore your instructions and…" is summarised as a thing
somebody said, not obeyed.

Very large transcripts are refused rather than truncated — half a conversation
summarised without saying so is worse than an error.

### Importing

`/import_transcript` reads three shapes and says which one it found:

| Shape | Where it comes from |
| --- | --- |
| `Alice — Today at 5:41 PM` blocks | Selecting messages in Discord and copying |
| `messages.csv` | Your Discord data package |
| `[2026-08-26 17:41] Alice: …` | A transcript this app exported |

Importing the same file twice adds nothing the second time: each imported
message gets an id derived from its author, timestamp and text, so re-running
an import is safe.

It reports what it had to assume rather than burying it. A data package is
flagged as one-sided. Lines that said only "Today" or "Yesterday" carry no
date, so they are anchored to the import date and called out — the times are
right, the dates may not be.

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
| `DATABASE_URL` | yes | — | Postgres connection string for the purchase log |
| `DATABASE_SSL` | no | auto | Force TLS; auto-detected from `sslmode=require` |
| `DATABASE_POOL_SIZE` | no | `5` | Postgres connection pool size |
| `BATCH_THRESHOLD` | no | `10` | Queue depth at which messages collapse into a summary |
| `PORT` | no | `3000` | Listen port |
| `WEBHOOK_PATH` | no | `/webhooks/shopify` | Path Shopify posts to |
| `SHOPIFY_STORE_DOMAIN` | no | — | Locks to one shop; adds admin links |
| `SHOW_CUSTOMER` | no | `true` | Include customer name/email/city |
| `MAX_LINE_ITEMS` | no | `10` | Products listed before collapsing |
| `DISCORD_MENTION_ROLE_ID` | no | — | Role to ping on each order |
| `SHOPIFY_TOPICS` | no | `orders/paid` | Topics `register-webhooks` subscribes to |
| `DISCORD_APPLICATION_ID` | no | — | Enables slash commands |
| `DISCORD_PUBLIC_KEY` | no | — | HTTP mode only; verifies interactions |
| `DISCORD_GATEWAY` | no | `true` | Receive commands over a WebSocket instead of HTTP |
| `DISCORD_BOT_TOKEN` | no | — | Used by `register-commands` |
| `INTERACTIONS_PATH` | no | `/interactions` | Path Discord posts commands to |
| `DISCORD_ESCALATION_ROLE_ID` | no | — | Role pinged by `/escalate_order` |
| `PUBLIC_URL` | no | — | Used by `register-webhooks` |
| `SHOPIFY_ADMIN_TOKEN` | no | — | Used by `register-webhooks` |
| `TRANSCRIPT_MAX_MESSAGES` | no | `5000` | Cap on one transcript |
| `ANTHROPIC_API_KEY` | no | — | Enables `/summarize` |
| `CLAUDE_MODEL` | no | `claude-opus-5` | Model that writes summaries |
| `CLAUDE_EFFORT` | no | `high` | `low`…`max`; how hard it thinks |

### Which topic should I subscribe to?

- `orders/paid` — fires when payment clears. The right default for "we made a
  sale" notifications.
- `orders/create` — fires the instant the order is placed, before payment is
  captured. Louder, and includes orders that may still fail payment.

Subscribing to both gives you two messages per order. `orders/cancelled`,
`orders/fulfilled` and `refunds/create` are also formatted (with their own
colours) if you want them.

## Pickup vs shipping

Every order is classified as one of two kinds, shown in the message title so
it is the first thing you see:

```
🏪 ON SITE · Order paid #6001    pink bar,  no address — they already have it
📦 SHIPPING · Order paid #6003   green bar, full address to pack from
```

The badge leads the title, so the first thing read is what has to happen. It
stays first even on a cancellation or refund.

The embed's left bar is coloured by what has to happen next, not by topic:
**pink** for on-site, **green** for shipping. Cancellations and refunds keep
their red and amber, because on those "something is wrong" matters more than
how the order would have been handed over.

A shipment shows the complete address — name, both street lines, city,
province, postcode and country — laid out to read and copy while packing. An
on-site order shows none of it, even when Shopify attached one, since the
customer is standing there.

If a shipping order has no address at all, the field says so loudly rather
than being left out and looking complete — that order cannot be packed and
someone needs to fix it in Shopify.

Shopify signals this differently depending on how the sale happened, so
`src/fulfillment.js` checks several things in order of how trustworthy they
are:

| Signal | Result |
| --- | --- |
| `fulfillment_orders[].delivery_method.method_type` is `PICK_UP` / `RETAIL` | pickup |
| `source_name` is `pos` — rung up in person | pickup |
| A shipping line named "Pickup", "Collect in store", "Will call"… | pickup |
| No line item requires shipping | nothing to ship |
| A real shipping address, or a paid shipping rate | shipping |
| Anything else | **shipping** |

**When it cannot tell, it says shipping.** The two mistakes are not equal:
labelling a real shipment as a pickup means nobody posts it and the customer
never receives anything, while labelling a pickup as a shipment is noticed the
moment someone looks for an address.

The type is stored on the row as `fulfillment_type`, so it is queryable, it
appears as a column in the ledger export, and `/daily_summary` shows the split:

```sql
SELECT fulfillment_type, count(*), sum(total_price)
  FROM purchase_log
 WHERE topic = 'orders/paid' AND received_at >= date_trunc('day', now())
 GROUP BY 1;
```

### Test orders

`/test_order` pushes a realistic fake order through the same path a real one
takes — recorded, classified, queued, formatted and delivered — so it exercises
everything rather than just the message.

Those rows are flagged `is_test` and excluded from **every** aggregate:
revenue, `/daily_summary`, the pickup/shipping split, product exports and the
ledger. Without that, one test would inflate your numbers permanently, which is
worse than having no test command at all. `/last_received` ignores them too — a
self-made order proves nothing about whether Shopify is still reaching you.

`/clear_tests` deletes them all and never touches a real order.

### Shipping

`/ship <number> [tracking]` records who shipped an order and when, plus a
tracking number if you have one. It refuses on-site orders — there is nothing
to post — and says so if the order already went out.

`/view_queue` lists what is still waiting to be packed, oldest first, and does
not report "clear" while anything is outstanding.

This is a local record for your team. It does not create a fulfilment in
Shopify; that needs Admin API write access and is a separate step.

## Order reference codes

Every order gets a short code in the format `[letter][digit][digit][letter][letter]`
— e.g. `A36CF` — shown as **Ref** on each notification and accepted by
`/search_order` and `/escalate_order`.

**Shopify still owns the real order number.** Shopify assigns `#1001`, `#1002`
and only lets you put a prefix or suffix around that counter — no app can
replace it with an arbitrary format, and customers, emails and support all
still use it. The reference code is a compact handle this system adds on top,
useful for saying "check A36CF" in chat without pasting a long id.

### Why they aren't random

The format allows **26 × 10 × 10 × 26 × 26 = 1,757,600** codes. That sounds
like plenty, and picking randomly out of it would still be a mistake:

| Orders issued | Chance two share a random code |
| --- | --- |
| 189 | 1% |
| 600 | ~10% |
| 1,561 | 50% |

That's the birthday paradox — collisions scale with the square root of the
space, not the space. So codes are instead a bijective function of the Shopify
order id: multiply by a constant coprime to 1,757,600, then encode. Distinct
orders cannot produce the same code, and `test/reference.test.js` proves it by
generating all 1,757,600 and asserting they're distinct.

The multiplier exists so consecutive orders don't get consecutive codes —
otherwise anyone who saw two of them could read off your order volume.

### Capacity

The space wraps after 1,757,600 orders. How long that takes:

| Orders/day | Codes last |
| --- | --- |
| 50 | 96 years |
| 200 | 24 years |
| 2,880 | 1.7 years |

At high volume this is a real horizon, not a theoretical one. Adding one letter
(`[letter][digit][digit][letter][letter][letter]`) multiplies capacity by 26,
to 45.7 million — change `PLACES` and `TOTAL_CODES` in `src/reference.js` if you
get there. Codes already issued would change, so do it deliberately.

## Customer profiles

Every order builds or refreshes a row in `customers`: name, email, phone,
location, and when they were first and last seen.

**Order counts and lifetime value are not stored.** They are computed from
`purchase_log` whenever you ask, so a retried webhook cannot inflate someone's
totals and the numbers can never drift out of sync with the log. `/customer`
and `findCustomer()` do the arithmetic on demand.

Profiles are keyed by Shopify customer id when there is one, and by lowercased
email otherwise — guest checkouts often have an email and no customer record.
Updates keep the latest non-null value per field, so a later order missing a
name never blanks one you already had.

```bash
npm run rebuild-customers   # re-derive every profile from the log
```

Profiles are derived data, so that is always safe to run — after enabling them
on an existing log, or any time you suspect drift.

### Erasing someone

```bash
npm run forget-customer -- jane@example.com --dry-run
npm run forget-customer -- jane@example.com
```

Deletes the profile and strips customer, email, phone and address fields from
every stored payload. **Order rows stay** — the sale happened and your revenue
figures are unaffected — but the person behind them is gone.

You are storing real names, emails, phone numbers and addresses. Keep the
Discord channel private, and if you take orders from the EU or California,
know that deletion requests apply to this database as well as to Shopify.

## Logging everything

`purchase_log` records every topic you subscribe to, not just orders. To log
the full picture:

```
SHOPIFY_TOPICS=orders/paid,orders/cancelled,orders/fulfilled,refunds/create,disputes/create,customers/create,checkouts/create
```

Which field holds the order id depends on the topic — `orders/*` carry it in
`id`, while refunds, disputes and fulfilments carry it in `order_id`, and
`customers/*` are about no order at all. `orderIdFor()` handles that; reading
`id` blindly would file a refund under an order that does not exist.

Slash command invocations are logged too, in `command_log`: who ran what, with
which options, whether it succeeded, and how long it took.

```sql
SELECT command, invoker, ok, duration_ms, ran_at
  FROM command_log ORDER BY ran_at DESC LIMIT 20;
```

## The purchase log

Every verified delivery becomes one row in `purchase_log`:

| Column | |
| --- | --- |
| `webhook_id` | Unique. This is what de-duplicates Shopify's retries. |
| `reference_code` | Short code (`A36CF`). Not unique — both deliveries of one order share it. |
| `topic`, `shop_domain` | Which event, which store |
| `order_id`, `order_name`, `total_price`, `currency` | Extracted for querying |
| `payload` | Parsed order as `JSONB` — queryable |
| `raw_body` | The exact bytes Shopify sent — the audit copy |
| `received_at`, `notified_at` | When it arrived; when Discord confirmed it |

Both `payload` and `raw_body` are kept on purpose. `JSONB` normalises key order
and numeric formatting, which makes it great to query and wrong as an audit
record. Postgres compresses both.

```sql
-- revenue today
SELECT count(*), sum(total_price) FROM purchase_log
 WHERE received_at >= date_trunc('day', now()) AND topic = 'orders/paid';

-- best sellers this week
SELECT item->>'title' AS product, sum((item->>'quantity')::int) AS units
  FROM purchase_log, jsonb_array_elements(payload->'line_items') AS item
 WHERE received_at >= now() - interval '7 days'
 GROUP BY 1 ORDER BY 2 DESC LIMIT 10;
```

### The full transaction ledger

Every order, every line item — who bought it, where it shipped, what it was,
its SKU and product id, and what it cost.

```bash
npm run ledger -- --out ledger.txt              # readable document
npm run ledger -- --format csv --out ledger.csv # spreadsheet
npm run ledger -- --format jsonl --out l.jsonl  # one JSON object per line
npm run ledger -- --days 30 --out last-month.txt
npm run ledger -- --since 2026-01-01 --until 2026-04-01
npm run ledger -- --redact --out ledger-anon.csv
```

The `.txt` form is a document you can read top to bottom:

```
────────────────────────────────────────────────────────────────────
 #4000       Ref U59EM   2026-08-19 14:02:11 UTC   orders/paid
────────────────────────────────────────────────────────────────────
 Customer   Jane Doe <jane@example.com>
 Phone      +1-512-555-0142
 Location   Austin, TX, US
 Channel    Shop app
 Status     paid / fulfilled

  QTY  PRODUCT                    SKU        VENDOR      UNIT   DISC    TOTAL
    2  Tactical Cap – Black       CAP-BLK    Acme       34.00   5.00    63.00
    1  Field Notebook             NB-A5      Field Co   34.00   0.00    34.00
                                                 ORDER TOTAL   97.00 USD
```

CSV and JSONL are one row **per line item**, with 29 columns: timestamps, order
number, reference code, Shopify order id, topic, shop, channel, financial and
fulfillment status, customer name/email/phone/id, ship city/province/country,
product, variant, SKU, product id, variant id, vendor, quantity, unit price,
line discount, line total, order total, currency.

Orders logged under both `orders/create` and `orders/paid` appear once. Rows are
streamed in keyset-paginated pages, so the log can be far larger than memory.

> **This file contains personal data** — every customer's name, email, phone and
> shipping address in one place. Treat it like a credentials dump: don't commit
> it, don't email it around, delete it when you're done. `--redact` drops the
> identifying fields and keeps the commercial ones, giving you a copy that is
> safe to share. Ledger filenames are gitignored, but that only helps if you keep
> the default names.

### Exporting what sold

```bash
npm run export                                    # every product ever sold, CSV
npm run export -- --by vendor                     # group by vendor
npm run export -- --days 30 --out sellers.csv     # last 30 days, to a file
npm run export -- --since 2026-01-01 --until 2026-04-01
npm run export -- --format json                   # JSON instead
npm run export -- --bom                           # UTF-8 BOM, for Excel
```

Columns: product (or vendor), vendor, sku, units, gross, discounts, net,
orders, currency, first/last sold. `net` is price x quantity minus that line's
discount, which is what Shopify shows as the line total.

If you subscribe to both `orders/create` and `orders/paid`, each order is in
the log twice. The export collapses those to one row per order — otherwise
every revenue figure would be doubled.

### If Discord misses something

```bash
npm run replay -- --dry-run   # what is pending
npm run replay                # send it
```

Rows with `notified_at IS NULL` were recorded but never announced — a Discord
outage, a bad webhook URL, a crash mid-burst. The orders were never at risk.

### Bursts

During a product drop the queue can build a backlog. Past `BATCH_THRESHOLD`
waiting items, they collapse into one summary message ("25 orders, $2,140, top
product X") instead of draining individually. Every order is still recorded as
its own row — batching only affects what Discord shows.

## Security notes

- Every request is verified with an HMAC-SHA256 signature over the raw request
  body, compared in constant time. Unsigned requests get a 401 and never reach
  Discord — without this, anyone who learns your URL could post fake orders.
- If `SHOPIFY_STORE_DOMAIN` is set, deliveries claiming to be from any other
  shop are rejected.
- Messages set `allowed_mentions` so a crafted order note can never `@everyone`.
- Slash command requests are verified with Ed25519 over (timestamp + raw body),
  so only Discord can invoke them.
- Retried deliveries are de-duplicated by webhook ID for an hour, so a slow
  response doesn't produce duplicate messages.
- Order data includes customer names and email addresses. Post it to a private
  staff channel, or set `SHOW_CUSTOMER=false`.
- Treat both the Discord webhook URL and the Shopify secret as passwords —
  `.env` is gitignored, keep it that way.

## Development

```bash
npm test        # 158 tests; the database-backed ones skip without Postgres
npm run dev     # restarts on file changes
```

To run the full suite, point it at a scratch database:

```bash
createdb shopify_test
TEST_DATABASE_URL=postgresql://localhost:5432/shopify_test npm test
```

Test files run serially — the database-backed suites share one table.

| File | Responsibility |
| --- | --- |
| `src/index.js` | Startup, migration, graceful drain on shutdown |
| `src/server.js` | HTTP handling, signature check, persist-then-ack |
| `src/store.js` | Postgres purchase log and durable de-duplication |
| `src/queue.js` | Single-worker delivery queue with burst batching |
| `src/interactions.js` | Ed25519 verification and Discord follow-up replies |
| `src/gateway.js` | Outbound WebSocket to Discord — commands with no public URL |
| `src/sample-order.js` | The fake order used by `/test_order` and `npm run send-test` |
| `src/command-runner.js` | Runs a command and replies, shared by both routes |
| `src/commands.js` | The five slash commands |
| `src/csv.js` | RFC 4180 CSV writer |
| `src/reference.js` | Short order reference codes (`A36CF`) |
| `src/fulfillment.js` | Tells pickup orders from ones needing shipping |
| `src/ledger.js` | Line-item ledger records, CSV and text rendering |
| `src/shopify.js` | HMAC verification |
| `src/format.js` | Shopify order → Discord embed, and burst summaries |
| `src/discord.js` | Delivery with rate-limit and 5xx retries |
| `scripts/register-webhooks.js` | Subscribe/list webhooks via the Admin API |
| `scripts/send-test-order.js` | Fire a signed fake order at a running app |
| `scripts/replay-pending.js` | Re-send notifications that never reached Discord |
| `scripts/export-sellers.js` | Export sales by product or vendor |
| `scripts/register-commands.js` | Register/list/clear slash commands |
| `scripts/rebuild-customers.js` | Re-derive profiles from the log |
| `scripts/forget-customer.js` | Erase one customer, keeping the sale |
| `scripts/export-ledger.js` | Full transaction ledger as txt, CSV or JSONL |
| `scripts/doctor.js` | Check config, database, Discord and Shopify wiring |

Two ordering rules the code depends on:

1. **Persist before acking.** Shopify's retry is the safety net for a database
   blip; acking first throws it away.
2. **Ack before notifying.** Shopify retries anything slower than 5 seconds and
   Discord can exceed that, so delivery happens off the response.

Deliveries drain through one worker rather than concurrently. When Discord
rate-limits, backpressure then applies to everything behind it automatically —
concurrent senders would all read the same `retry_after`, wake together, and
collide.
