import pg from 'pg';
import { referenceFor, isReference } from './reference.js';
import { classifyFulfillment } from './fulfillment.js';

/**
 * Durable purchase log.
 *
 * Shopify remains the system of record for orders — this is an independent,
 * queryable second copy. Two jobs:
 *   1. Never lose a delivery Shopify considers acknowledged. The row is
 *      written *before* the webhook is acked, so a failed write returns 500
 *      and Shopify redelivers (it retries for up to 48 hours).
 *   2. De-duplicate retried deliveries durably, via the unique constraint on
 *      webhook_id, so a restart mid-burst cannot produce double notifications.
 *
 * The raw request body is stored verbatim alongside the parsed JSONB. JSONB
 * normalises key order and numeric formatting, so it is the queryable copy,
 * not the audit copy. Postgres TOAST-compresses both.
 */

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS purchase_log (
    id            BIGSERIAL PRIMARY KEY,
    webhook_id    TEXT UNIQUE,
    topic         TEXT        NOT NULL,
    shop_domain   TEXT,
    order_id      BIGINT,
    order_name    TEXT,
    total_price   NUMERIC(14,2),
    currency      TEXT,
    order_created_at TIMESTAMPTZ,
    received_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    notified_at   TIMESTAMPTZ,
    payload       JSONB       NOT NULL,
    raw_body      TEXT        NOT NULL,
    escalated_at    TIMESTAMPTZ,
    escalated_by    TEXT,
    escalation_note TEXT,
    reference_code  TEXT,
    fulfillment_type TEXT,
    is_test         BOOLEAN NOT NULL DEFAULT false,
    shipped_at      TIMESTAMPTZ,
    shipped_by      TEXT,
    tracking_number TEXT
  );

  -- Added after the first release; harmless on a fresh install.
  ALTER TABLE purchase_log ADD COLUMN IF NOT EXISTS escalated_at    TIMESTAMPTZ;
  ALTER TABLE purchase_log ADD COLUMN IF NOT EXISTS escalated_by    TEXT;
  ALTER TABLE purchase_log ADD COLUMN IF NOT EXISTS escalation_note TEXT;
  ALTER TABLE purchase_log ADD COLUMN IF NOT EXISTS reference_code   TEXT;
  ALTER TABLE purchase_log ADD COLUMN IF NOT EXISTS fulfillment_type TEXT;
  ALTER TABLE purchase_log ADD COLUMN IF NOT EXISTS is_test         BOOLEAN NOT NULL DEFAULT false;
  ALTER TABLE purchase_log ADD COLUMN IF NOT EXISTS shipped_at      TIMESTAMPTZ;
  ALTER TABLE purchase_log ADD COLUMN IF NOT EXISTS shipped_by      TEXT;
  ALTER TABLE purchase_log ADD COLUMN IF NOT EXISTS tracking_number TEXT;

  CREATE INDEX IF NOT EXISTS purchase_log_received_at_idx ON purchase_log (received_at DESC);
  CREATE INDEX IF NOT EXISTS purchase_log_order_id_idx    ON purchase_log (order_id);
  CREATE INDEX IF NOT EXISTS purchase_log_topic_idx       ON purchase_log (topic, received_at DESC);
  -- Not unique on purpose: one order logged under both orders/create and
  -- orders/paid is two rows that share a reference code, which is correct.
  CREATE INDEX IF NOT EXISTS purchase_log_reference_idx    ON purchase_log (reference_code);
  CREATE INDEX IF NOT EXISTS purchase_log_fulfillment_idx  ON purchase_log (fulfillment_type, received_at DESC);

  -- Customer profiles. Identity only: order counts and lifetime value are
  -- derived from purchase_log on demand, so they can never drift out of sync
  -- with the log or be double counted by a retried webhook.
  CREATE TABLE IF NOT EXISTS customers (
    id            BIGSERIAL PRIMARY KEY,
    shop_domain   TEXT NOT NULL DEFAULT '',
    customer_key  TEXT NOT NULL,
    customer_id   BIGINT,
    email         TEXT,
    first_name    TEXT,
    last_name     TEXT,
    phone         TEXT,
    city          TEXT,
    province      TEXT,
    country       TEXT,
    accepts_marketing BOOLEAN,
    first_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_seen_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (shop_domain, customer_key)
  );

  CREATE INDEX IF NOT EXISTS customers_email_idx ON customers (lower(email));
  CREATE INDEX IF NOT EXISTS customers_last_seen_idx ON customers (last_seen_at DESC);

  -- Audit trail of slash commands.
  CREATE TABLE IF NOT EXISTS command_log (
    id          BIGSERIAL PRIMARY KEY,
    command     TEXT NOT NULL,
    invoker_id  TEXT,
    invoker     TEXT,
    options     JSONB,
    ok          BOOLEAN NOT NULL,
    error       TEXT,
    duration_ms INTEGER,
    ran_at      TIMESTAMPTZ NOT NULL DEFAULT now()
  );

  CREATE INDEX IF NOT EXISTS command_log_ran_at_idx ON command_log (ran_at DESC);

  -- Conversation transcripts.
  --
  -- Discord never hands an app the contents of a DM between two people. The
  -- one exception is a message context menu command: when someone right-clicks
  -- a message and picks our app, the interaction carries that message in full.
  -- So a transcript is assembled a message at a time, by its owner, out of
  -- messages they chose to add. Nothing arrives here any other way.
  CREATE TABLE IF NOT EXISTS transcript_sessions (
    id         BIGSERIAL PRIMARY KEY,
    owner_id   TEXT NOT NULL,
    owner      TEXT,
    title      TEXT,
    started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    ended_at   TIMESTAMPTZ
  );

  -- One open transcript per person, enforced by the database rather than by a
  -- read-then-write check that two quick taps could both pass.
  CREATE UNIQUE INDEX IF NOT EXISTS transcript_sessions_open_idx
    ON transcript_sessions (owner_id) WHERE ended_at IS NULL;
  CREATE INDEX IF NOT EXISTS transcript_sessions_owner_idx
    ON transcript_sessions (owner_id, started_at DESC);

  CREATE TABLE IF NOT EXISTS transcript_messages (
    id          BIGSERIAL PRIMARY KEY,
    session_id  BIGINT NOT NULL REFERENCES transcript_sessions (id) ON DELETE CASCADE,
    message_id  TEXT NOT NULL,
    channel_id  TEXT,
    guild_id    TEXT,
    author_id   TEXT,
    author      TEXT,
    content     TEXT NOT NULL,
    attachments INTEGER NOT NULL DEFAULT 0,
    sent_at     TIMESTAMPTZ NOT NULL,
    added_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    -- Adding the same message twice is a slip, not a second line.
    UNIQUE (session_id, message_id)
  );

  -- Ordered by when the message was sent, not when it was added, so tagging
  -- messages out of order still reads as the conversation.
  CREATE INDEX IF NOT EXISTS transcript_messages_session_idx
    ON transcript_messages (session_id, sent_at);
`;

/**
 * Collapses the log to one row per order. A store subscribed to both
 * orders/create and orders/paid logs each order twice; aggregates that ignore
 * that report double the revenue. Prefers the orders/paid copy, then the
 * earliest received. $1 is the inclusive start, $2 the exclusive end (nullable).
 */
const DISTINCT_ORDERS_CTE = `
  WITH distinct_orders AS (
    SELECT DISTINCT ON (order_id)
           order_id, order_name, total_price, currency, payload, received_at
      FROM purchase_log
     WHERE topic IN ('orders/paid', 'orders/create')
       AND order_id IS NOT NULL
       AND NOT is_test
       AND received_at >= $1
       AND ($2::timestamptz IS NULL OR received_at < $2::timestamptz)
     ORDER BY order_id, (topic = 'orders/paid') DESC, received_at ASC
  )
`;

function num(value) {
  // Number(null) and Number('') are both 0, which would quietly turn a missing
  // order id or price into a real zero. Absent must stay absent.
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** True for payloads whose own `id` is an order id. */
export function isOrderTopic(topic) {
  return String(topic || '').startsWith('orders/');
}

/**
 * Which order a webhook is about. Only orders/* carry the order in `id`;
 * refunds, disputes and fulfilments carry it in `order_id`, and topics like
 * customers/create or inventory_levels/update are about no order at all.
 * Reading `id` blindly would file a refund under an order that does not exist.
 */
export function orderIdFor(topic, payload) {
  if (isOrderTopic(topic)) return num(payload.id);
  return num(payload.order_id);
}

/**
 * Stable key for a customer. Shopify's numeric id when present, otherwise the
 * lowercased email — guest checkouts often have an email and no customer
 * record.
 */
export function customerKeyFor(payload) {
  const customer = payload.customer || {};
  if (customer.id !== null && customer.id !== undefined && customer.id !== '') {
    return `id:${customer.id}`;
  }
  const email = payload.email || payload.contact_email || customer.email;
  return email ? `email:${String(email).trim().toLowerCase()}` : null;
}

function timestamp(value) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function createPool(config) {
  const { Pool } = pg;
  return new Pool({
    connectionString: config.databaseUrl,
    ssl: config.databaseSsl ? { rejectUnauthorized: false } : undefined,
    max: config.databasePoolSize ?? 5,
    // Fail fast rather than hanging the webhook handler past Shopify's timeout.
    connectionTimeoutMillis: 5000,
  });
}

export function createStore(pool) {
  return {
    async migrate() {
      await pool.query(SCHEMA);
    },

    /**
     * Records one webhook delivery.
     * @returns {Promise<{stored: boolean, id: number|null}>}
     *   stored:false means this webhook_id was already recorded — a Shopify
     *   retry — and the caller should not notify Discord again.
     */
    async record({ webhookId, topic, shopDomain, order, rawBody, isTest = false }) {
      const result = await pool.query(
        `INSERT INTO purchase_log
           (webhook_id, topic, shop_domain, order_id, order_name,
            total_price, currency, order_created_at, payload, raw_body,
            reference_code, fulfillment_type, is_test)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
         ON CONFLICT (webhook_id) DO NOTHING
         RETURNING id, reference_code`,
        [
          webhookId || null,
          topic,
          shopDomain || null,
          orderIdFor(topic, order),
          order.name || null,
          num(order.total_price ?? order.current_total_price),
          order.currency || null,
          timestamp(order.created_at || order.processed_at),
          JSON.stringify(order),
          rawBody.toString('utf8'),
          // Derived from the Shopify order id, so both deliveries of the same
          // order carry the same code.
          referenceFor(orderIdFor(topic, order)),
          // Only meaningful for orders; a refund or customer event has no
          // fulfillment of its own.
          isOrderTopic(topic) ? classifyFulfillment(order).type : null,
          Boolean(isTest),
        ]
      );

      if (result.rowCount === 0) return { stored: false, id: null, reference: null };
      return {
        stored: true,
        id: result.rows[0].id,
        reference: result.rows[0].reference_code,
      };
    },

    /**
     * Records or refreshes a customer profile from an order payload.
     * Identity only — never counts or totals, so a retried webhook cannot
     * inflate anything. Safe to call repeatedly.
     */
    async upsertCustomer({ shopDomain, order }) {
      const key = customerKeyFor(order);
      if (!key) return null;

      const customer = order.customer || {};
      const address = order.shipping_address || order.billing_address || customer.default_address || {};
      const email = order.email || order.contact_email || customer.email || null;

      const result = await pool.query(
        `INSERT INTO customers
           (shop_domain, customer_key, customer_id, email, first_name, last_name,
            phone, city, province, country, accepts_marketing)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         ON CONFLICT (shop_domain, customer_key) DO UPDATE SET
           -- Keep the latest non-null value for each field; a later order with
           -- a missing name must not blank out one we already have.
           customer_id       = coalesce(EXCLUDED.customer_id, customers.customer_id),
           email             = coalesce(EXCLUDED.email, customers.email),
           first_name        = coalesce(EXCLUDED.first_name, customers.first_name),
           last_name         = coalesce(EXCLUDED.last_name, customers.last_name),
           phone             = coalesce(EXCLUDED.phone, customers.phone),
           city              = coalesce(EXCLUDED.city, customers.city),
           province          = coalesce(EXCLUDED.province, customers.province),
           country           = coalesce(EXCLUDED.country, customers.country),
           accepts_marketing = coalesce(EXCLUDED.accepts_marketing, customers.accepts_marketing),
           last_seen_at      = now()
         RETURNING id, customer_key`,
        [
          shopDomain || '',
          key,
          num(customer.id),
          email,
          customer.first_name || address.first_name || null,
          customer.last_name || address.last_name || null,
          customer.phone || address.phone || order.phone || null,
          address.city || null,
          address.province_code || address.province || null,
          address.country_code || address.country || null,
          typeof customer.accepts_marketing === 'boolean' ? customer.accepts_marketing : null,
        ]
      );
      return result.rows[0];
    },

    /**
     * A customer profile plus their order history, looked up by email,
     * Shopify customer id, or reference-style key.
     * Totals come from purchase_log, not from stored counters.
     */
    async findCustomer(query) {
      const trimmed = String(query || '').trim();
      if (!trimmed) return null;

      const asNumber = /^\d+$/.test(trimmed) ? Number(trimmed) : null;
      const profile = await pool.query(
        `SELECT * FROM customers
          WHERE lower(email) = lower($1)
             OR ($2::bigint IS NOT NULL AND customer_id = $2::bigint)
             OR customer_key = $1
          ORDER BY last_seen_at DESC
          LIMIT 1`,
        [trimmed, asNumber]
      );
      if (!profile.rows.length) return null;
      const row = profile.rows[0];

      const stats = await pool.query(
        `${DISTINCT_ORDERS_CTE}
         SELECT count(*)::int                 AS orders,
                coalesce(sum(total_price), 0) AS spend,
                max(currency)                 AS currency,
                min(received_at)              AS first_order_at,
                max(received_at)              AS last_order_at
           FROM distinct_orders
          WHERE ($3::text IS NOT NULL AND payload->'customer'->>'id' = $3::text)
             OR ($4::text IS NOT NULL
                 AND lower(coalesce(payload->>'email', payload->>'contact_email')) = lower($4::text))`,
        [
          new Date(0).toISOString(),
          null,
          row.customer_id ? String(row.customer_id) : null,
          row.email || null,
        ]
      );

      return { ...row, stats: stats.rows[0] };
    },

    /** Most recent customer profiles. */
    async recentCustomers(limit = 10) {
      const result = await pool.query(
        `SELECT email, first_name, last_name, city, country, last_seen_at
           FROM customers ORDER BY last_seen_at DESC LIMIT $1`,
        [limit]
      );
      return result.rows;
    },

    async customerCount() {
      const result = await pool.query('SELECT count(*)::int AS n FROM customers');
      return result.rows[0].n;
    },

    /**
     * Erases a customer profile and scrubs their details from stored payloads.
     * For a deletion request, or Shopify's customers/redact webhook.
     */
    async forgetCustomer(query) {
      const found = await this.findCustomer(query);
      if (!found) return { removed: 0, scrubbed: 0 };

      const scrubbed = await pool.query(
        `UPDATE purchase_log
            SET payload = payload
                  - 'customer' - 'email' - 'contact_email' - 'phone'
                  - 'billing_address' - 'shipping_address',
                raw_body = '{"redacted":true}'
          WHERE ($1::text IS NOT NULL AND payload->'customer'->>'id' = $1::text)
             OR ($2::text IS NOT NULL
                 AND lower(coalesce(payload->>'email', payload->>'contact_email')) = lower($2::text))`,
        [found.customer_id ? String(found.customer_id) : null, found.email || null]
      );

      const removed = await pool.query('DELETE FROM customers WHERE id = $1', [found.id]);
      return { removed: removed.rowCount, scrubbed: scrubbed.rowCount };
    },

    /**
     * One page of orders for the ledger export, de-duplicated and in arrival
     * order.
     *
     * De-duplication runs over the whole window first, then the result is
     * paginated by the chosen row's id. Filtering by id before DISTINCT ON
     * would let a later page pick a different row for an order whose preferred
     * copy had already scrolled past.
     *
     * Keyset pagination rather than OFFSET, so cost does not climb as the log
     * grows and a concurrent insert cannot shift the window under us.
     */
    async ordersAfter({ afterId = 0, limit = 500, since = null, until = null } = {}) {
      const result = await pool.query(
        `WITH distinct_orders AS (
           SELECT DISTINCT ON (order_id)
                  id, order_id, order_name, total_price, currency, payload,
                  received_at, reference_code, topic, shop_domain
             FROM purchase_log
            WHERE topic IN ('orders/paid', 'orders/create')
              AND order_id IS NOT NULL
              AND NOT is_test
              AND received_at >= $1
              AND ($2::timestamptz IS NULL OR received_at < $2::timestamptz)
            ORDER BY order_id, (topic = 'orders/paid') DESC, received_at ASC
         )
         SELECT * FROM distinct_orders
          WHERE id > $3
          ORDER BY id ASC
          LIMIT $4`,
        [since || new Date(0).toISOString(), until, afterId, limit]
      );
      return result.rows;
    },

    /** Marks an order as shipped, with who did it and any tracking number. */
    async markShipped(rowId, { by, tracking }) {
      const result = await pool.query(
        `UPDATE purchase_log
            SET shipped_at = now(), shipped_by = $2, tracking_number = $3
          WHERE id = $1 AND shipped_at IS NULL
          RETURNING id, order_name, reference_code, shipped_at, tracking_number`,
        [rowId, by || null, tracking || null]
      );
      return result.rows[0] || null;
    },

    /** The packing queue: orders needing shipping that have not gone out. */
    async unshipped(limit = 25) {
      const result = await pool.query(
        `SELECT DISTINCT ON (order_id)
                id, order_id, order_name, reference_code, total_price, currency,
                received_at, is_test
           FROM purchase_log
          WHERE topic IN ('orders/paid', 'orders/create')
            AND order_id IS NOT NULL
            AND fulfillment_type = 'shipping'
            AND shipped_at IS NULL
          ORDER BY order_id, (topic = 'orders/paid') DESC, received_at ASC
          LIMIT $1`,
        [limit]
      );
      // Oldest first: those have been waiting longest.
      return result.rows.sort((a, b) => new Date(a.received_at) - new Date(b.received_at));
    },

    /** Removes every test order. Real orders are never touched. */
    async clearTests() {
      const result = await pool.query('DELETE FROM purchase_log WHERE is_test');
      return result.rowCount;
    },

    async testCount() {
      const result = await pool.query('SELECT count(*)::int AS n FROM purchase_log WHERE is_test');
      return result.rows[0].n;
    },

    /** Records a slash command invocation. */
    async logCommand({ command, invoker, options, ok, error, durationMs }) {
      await pool.query(
        `INSERT INTO command_log (command, invoker_id, invoker, options, ok, error, duration_ms)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [
          command,
          invoker?.id || null,
          invoker?.name || null,
          JSON.stringify(options || {}),
          Boolean(ok),
          error ? String(error).slice(0, 1000) : null,
          Number.isFinite(durationMs) ? Math.round(durationMs) : null,
        ]
      );
    },

    async recentCommands(limit = 10) {
      const result = await pool.query(
        `SELECT command, invoker, ok, error, duration_ms, ran_at
           FROM command_log ORDER BY ran_at DESC LIMIT $1`,
        [limit]
      );
      return result.rows;
    },

    /** When anything was last received from Shopify, and what it was. */
    async lastReceived() {
      const result = await pool.query(
        `SELECT topic, order_name, reference_code, received_at
           FROM purchase_log
          WHERE NOT is_test
          ORDER BY received_at DESC LIMIT 1`
      );
      return result.rows[0] || null;
    },

    /** Counts per topic, for /diagnose. */
    async topicCounts(since) {
      const result = await pool.query(
        `SELECT topic, count(*)::int AS n, max(received_at) AS latest
           FROM purchase_log
          WHERE ($1::timestamptz IS NULL OR received_at >= $1::timestamptz)
          GROUP BY topic ORDER BY n DESC`,
        [since || null]
      );
      return result.rows;
    },

    /** Open escalations, oldest first — the ones needing attention longest. */
    async openEscalations(limit = 25) {
      const result = await pool.query(
        `SELECT id, order_name, reference_code, total_price, currency,
                escalated_at, escalated_by, escalation_note
           FROM purchase_log
          WHERE escalated_at IS NOT NULL
          ORDER BY escalated_at ASC
          LIMIT $1`,
        [limit]
      );
      return result.rows;
    },

    /** Clears an escalation. Returns the updated row, or null. */
    async resolveEscalation(rowId, { by, note }) {
      const result = await pool.query(
        `UPDATE purchase_log
            SET escalated_at = NULL,
                escalation_note = CASE
                  WHEN $3::text IS NOT NULL
                    THEN coalesce(escalation_note || ' | ', '') || 'resolved by ' || coalesce($2,'someone') || ': ' || $3
                  ELSE escalation_note END
          WHERE id = $1 AND escalated_at IS NOT NULL
          RETURNING id, order_name, reference_code, escalation_note`,
        [rowId, by || null, note || null]
      );
      return result.rows[0] || null;
    },

    /** Marks a row as successfully announced in Discord. Best-effort. */
    async markNotified(id) {
      if (!id) return;
      await pool.query('UPDATE purchase_log SET notified_at = now() WHERE id = $1', [id]);
    },

    /** Rows that were recorded but never made it to Discord. */
    async unnotified(limit = 50) {
      const result = await pool.query(
        `SELECT id, topic, shop_domain, payload
           FROM purchase_log
          WHERE notified_at IS NULL
          ORDER BY received_at ASC
          LIMIT $1`,
        [limit]
      );
      return result.rows;
    },

    /**
     * One row per order, de-duplicated.
     *
     * Subscribing to both orders/create and orders/paid records the same order
     * twice under different webhook ids. Every aggregate has to collapse those
     * or revenue doubles. orders/paid wins when both are present.
     */
    distinctOrdersCte: DISTINCT_ORDERS_CTE,

    /** Totals for a digest, e.g. since midnight. */
    async summary(since, until = null) {
      const result = await pool.query(
        `${DISTINCT_ORDERS_CTE}
         SELECT count(*)::int                AS orders,
                coalesce(sum(total_price),0) AS revenue,
                max(currency)                AS currency
           FROM distinct_orders`,
        [since, until]
      );
      return result.rows[0];
    },

    /** Orders and revenue split by pickup vs shipping. */
    async fulfillmentSplit(since, until = null) {
      const result = await pool.query(
        `WITH distinct_orders AS (
           SELECT DISTINCT ON (order_id)
                  total_price, currency,
                  coalesce(fulfillment_type, 'shipping') AS fulfillment_type
             FROM purchase_log
            WHERE topic IN ('orders/paid', 'orders/create')
              AND order_id IS NOT NULL
              AND NOT is_test
              AND received_at >= $1
              AND ($2::timestamptz IS NULL OR received_at < $2::timestamptz)
            ORDER BY order_id, (topic = 'orders/paid') DESC, received_at ASC
         )
         SELECT fulfillment_type              AS type,
                count(*)::int                 AS orders,
                coalesce(sum(total_price), 0) AS revenue,
                max(currency)                 AS currency
           FROM distinct_orders
          GROUP BY 1 ORDER BY orders DESC`,
        [since, until]
      );
      return result.rows;
    },

    /**
     * Everything sold in a window, grouped by product or by vendor.
     * Line-item revenue is price × quantity minus that line's discount, which
     * is what Shopify shows as the line total.
     */
    async productSales({ since, until = null, groupBy = 'product' } = {}) {
      if (!['product', 'vendor'].includes(groupBy)) {
        throw new Error(`groupBy must be "product" or "vendor", got "${groupBy}"`);
      }

      const grouping =
        groupBy === 'vendor'
          ? `coalesce(nullif(btrim(item->>'vendor'), ''), '(no vendor)')`
          : `coalesce(nullif(btrim(item->>'title'), ''), '(untitled)')`;

      const extraColumns =
        groupBy === 'product'
          ? `, coalesce(nullif(btrim(max(item->>'vendor')), ''), '') AS vendor,
               coalesce(nullif(btrim(max(item->>'sku')), ''), '')    AS sku`
          : '';

      const result = await pool.query(
        `${DISTINCT_ORDERS_CTE},
         items AS (
           SELECT o.order_id,
                  o.currency,
                  o.received_at,
                  item,
                  coalesce((item->>'quantity')::numeric, 0)       AS quantity,
                  coalesce((item->>'price')::numeric, 0)          AS unit_price,
                  coalesce((item->>'total_discount')::numeric, 0) AS discount
             FROM distinct_orders o,
                  jsonb_array_elements(coalesce(o.payload->'line_items', '[]'::jsonb)) AS item
         )
         SELECT ${grouping}                                      AS name
                ${extraColumns},
                sum(quantity)::bigint                            AS units,
                round(sum(quantity * unit_price), 2)             AS gross,
                round(sum(discount), 2)                          AS discounts,
                round(sum(quantity * unit_price - discount), 2)  AS net,
                count(DISTINCT order_id)::int                    AS orders,
                max(currency)                                    AS currency,
                min(received_at)                                 AS first_sold,
                max(received_at)                                 AS last_sold
           FROM items
          GROUP BY 1
          ORDER BY units DESC, net DESC, name ASC`,
        [since, until]
      );
      return result.rows;
    },

    /**
     * Finds one order by whatever the user typed: "#1042", "1042", or the
     * numeric Shopify order id. Returns the most recent matching delivery.
     */
    async findOrder(query) {
      const trimmed = String(query || '').trim().replace(/^#/, '');
      if (!trimmed) return null;

      const asNumber = /^\d+$/.test(trimmed) ? Number(trimmed) : null;
      const asReference = isReference(trimmed) ? trimmed.toUpperCase() : null;
      const result = await pool.query(
        `SELECT id, topic, shop_domain, order_id, order_name, total_price,
                currency, received_at, notified_at, escalated_at, escalated_by,
                escalation_note, reference_code, payload
           FROM purchase_log
          WHERE order_name = $1
             OR order_name = '#' || $1
             OR ($2::bigint IS NOT NULL AND order_id = $2::bigint)
             OR ($3::text IS NOT NULL AND reference_code = $3::text)
          ORDER BY (topic = 'orders/paid') DESC, received_at DESC
          LIMIT 1`,
        [trimmed, asNumber, asReference]
      );
      return result.rows[0] || null;
    },

    /** Flags an order for follow-up. Returns the updated row, or null. */
    async escalate(rowId, { by, note }) {
      const result = await pool.query(
        `UPDATE purchase_log
            SET escalated_at = now(), escalated_by = $2, escalation_note = $3
          WHERE id = $1
          RETURNING id, order_name, escalated_at, escalated_by, escalation_note`,
        [rowId, by || null, note || null]
      );
      return result.rows[0] || null;
    },

    /** Orders flagged for follow-up and not yet cleared. */
    async escalations(limit = 25) {
      const result = await pool.query(
        `SELECT order_name, escalated_at, escalated_by, escalation_note
           FROM purchase_log
          WHERE escalated_at IS NOT NULL
          ORDER BY escalated_at DESC
          LIMIT $1`,
        [limit]
      );
      return result.rows;
    },

    /** How many recorded purchases are still waiting on a Discord message. */
    async pendingCount() {
      const result = await pool.query(
        'SELECT count(*)::int AS n FROM purchase_log WHERE notified_at IS NULL'
      );
      return result.rows[0].n;
    },

    /** Best sellers for a digest. */
    async topProducts(since, limit = 5) {
      const rows = await this.productSales({ since });
      return rows.slice(0, limit);
    },

    /* ── Conversation transcripts ─────────────────────────────────────── */

    /**
     * Opens a transcript for someone. Returns null when they already have one
     * open — the partial unique index decides that, so two quick taps cannot
     * both win.
     */
    async openTranscript({ ownerId, owner, title }) {
      const result = await pool.query(
        `INSERT INTO transcript_sessions (owner_id, owner, title)
         VALUES ($1,$2,$3)
         ON CONFLICT (owner_id) WHERE ended_at IS NULL DO NOTHING
         RETURNING id, owner_id, owner, title, started_at`,
        [String(ownerId), owner || null, title || null]
      );
      return result.rows[0] || null;
    },

    /** Someone's open transcript, if they have one. */
    async openTranscriptFor(ownerId) {
      const result = await pool.query(
        `SELECT id, owner_id, owner, title, started_at
           FROM transcript_sessions
          WHERE owner_id = $1 AND ended_at IS NULL`,
        [String(ownerId)]
      );
      return result.rows[0] || null;
    },

    /**
     * Adds one message to a transcript.
     * @returns {Promise<boolean>} false when this message is already in it.
     */
    async addTranscriptMessage({
      sessionId, messageId, channelId, guildId,
      authorId, author, content, attachments = 0, sentAt,
    }) {
      const result = await pool.query(
        `INSERT INTO transcript_messages
           (session_id, message_id, channel_id, guild_id,
            author_id, author, content, attachments, sent_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         ON CONFLICT (session_id, message_id) DO NOTHING
         RETURNING id`,
        [
          sessionId,
          String(messageId),
          channelId ? String(channelId) : null,
          guildId ? String(guildId) : null,
          authorId ? String(authorId) : null,
          author || null,
          content,
          Number.isFinite(attachments) ? attachments : 0,
          timestamp(sentAt) || new Date().toISOString(),
        ]
      );
      return result.rowCount > 0;
    },

    /** Closes someone's open transcript. Returns null if they had none. */
    async closeTranscript(ownerId) {
      const result = await pool.query(
        `UPDATE transcript_sessions
            SET ended_at = now()
          WHERE owner_id = $1 AND ended_at IS NULL
          RETURNING id, owner_id, owner, title, started_at, ended_at`,
        [String(ownerId)]
      );
      return result.rows[0] || null;
    },

    /**
     * Finds one of someone's transcripts. A bare number is an id; anything
     * else means "the one I am working on, or my most recent".
     *
     * Scoped to the owner in the query itself, not checked afterwards: a
     * transcript is private, and passing someone else's id must find nothing
     * rather than find a row we then remember to reject.
     */
    async findTranscript(query, ownerId) {
      const trimmed = String(query || '').trim().replace(/^#/, '');
      if (/^\d+$/.test(trimmed)) {
        const result = await pool.query(
          'SELECT * FROM transcript_sessions WHERE id = $1 AND owner_id = $2',
          [Number(trimmed), String(ownerId)]
        );
        return result.rows[0] || null;
      }
      const result = await pool.query(
        `SELECT * FROM transcript_sessions
          WHERE owner_id = $1
          ORDER BY (ended_at IS NULL) DESC, started_at DESC
          LIMIT 1`,
        [String(ownerId)]
      );
      return result.rows[0] || null;
    },

    /** Everything in one transcript, in the order the messages were sent. */
    async transcriptMessages(sessionId, limit = 10_000) {
      const result = await pool.query(
        `SELECT author, author_id, channel_id, guild_id, content,
                attachments, sent_at
           FROM transcript_messages
          WHERE session_id = $1
          ORDER BY sent_at, id
          LIMIT $2`,
        [sessionId, limit]
      );
      return result.rows;
    },

    /** How many messages a transcript holds. */
    async transcriptMessageCount(sessionId) {
      const result = await pool.query(
        'SELECT count(*)::int AS n FROM transcript_messages WHERE session_id = $1',
        [sessionId]
      );
      return result.rows[0].n;
    },

    /** Someone's transcripts with their message counts, newest first. */
    async recentTranscripts(ownerId, limit = 10) {
      const result = await pool.query(
        `SELECT s.id, s.title, s.started_at, s.ended_at,
                count(m.id)::int AS message_count
           FROM transcript_sessions s
           LEFT JOIN transcript_messages m ON m.session_id = s.id
          WHERE s.owner_id = $1
          GROUP BY s.id
          ORDER BY s.started_at DESC
          LIMIT $2`,
        [String(ownerId), limit]
      );
      return result.rows;
    },

    /**
     * Deletes a transcript and everything in it. Owner-scoped for the same
     * reason findTranscript is. The cascade means "forget this" really does.
     */
    async forgetTranscript(sessionId, ownerId) {
      const result = await pool.query(
        'DELETE FROM transcript_sessions WHERE id = $1 AND owner_id = $2',
        [sessionId, String(ownerId)]
      );
      return result.rowCount > 0;
    },

    async close() {
      await pool.end();
    },
  };
}
