import pg from 'pg';
import { referenceFor, isReference } from './reference.js';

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
    reference_code  TEXT
  );

  -- Added after the first release; harmless on a fresh install.
  ALTER TABLE purchase_log ADD COLUMN IF NOT EXISTS escalated_at    TIMESTAMPTZ;
  ALTER TABLE purchase_log ADD COLUMN IF NOT EXISTS escalated_by    TEXT;
  ALTER TABLE purchase_log ADD COLUMN IF NOT EXISTS escalation_note TEXT;
  ALTER TABLE purchase_log ADD COLUMN IF NOT EXISTS reference_code  TEXT;

  CREATE INDEX IF NOT EXISTS purchase_log_received_at_idx ON purchase_log (received_at DESC);
  CREATE INDEX IF NOT EXISTS purchase_log_order_id_idx    ON purchase_log (order_id);
  CREATE INDEX IF NOT EXISTS purchase_log_topic_idx       ON purchase_log (topic, received_at DESC);
  -- Not unique on purpose: one order logged under both orders/create and
  -- orders/paid is two rows that share a reference code, which is correct.
  CREATE INDEX IF NOT EXISTS purchase_log_reference_idx    ON purchase_log (reference_code);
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
    async record({ webhookId, topic, shopDomain, order, rawBody }) {
      const result = await pool.query(
        `INSERT INTO purchase_log
           (webhook_id, topic, shop_domain, order_id, order_name,
            total_price, currency, order_created_at, payload, raw_body,
            reference_code)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         ON CONFLICT (webhook_id) DO NOTHING
         RETURNING id, reference_code`,
        [
          webhookId || null,
          topic,
          shopDomain || null,
          num(order.id),
          order.name || null,
          num(order.total_price ?? order.current_total_price),
          order.currency || null,
          timestamp(order.created_at || order.processed_at),
          JSON.stringify(order),
          rawBody.toString('utf8'),
          // Derived from the Shopify order id, so both deliveries of the same
          // order carry the same code.
          referenceFor(num(order.id)),
        ]
      );

      if (result.rowCount === 0) return { stored: false, id: null, reference: null };
      return {
        stored: true,
        id: result.rows[0].id,
        reference: result.rows[0].reference_code,
      };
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

    async close() {
      await pool.end();
    },
  };
}
