import pg from 'pg';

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
    raw_body      TEXT        NOT NULL
  );

  CREATE INDEX IF NOT EXISTS purchase_log_received_at_idx ON purchase_log (received_at DESC);
  CREATE INDEX IF NOT EXISTS purchase_log_order_id_idx    ON purchase_log (order_id);
  CREATE INDEX IF NOT EXISTS purchase_log_topic_idx       ON purchase_log (topic, received_at DESC);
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
            total_price, currency, order_created_at, payload, raw_body)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
         ON CONFLICT (webhook_id) DO NOTHING
         RETURNING id`,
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
        ]
      );

      if (result.rowCount === 0) return { stored: false, id: null };
      return { stored: true, id: result.rows[0].id };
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

    /** Totals for a digest, e.g. since midnight. */
    async summary(since) {
      const result = await pool.query(
        `SELECT count(*)::int              AS orders,
                coalesce(sum(total_price),0) AS revenue,
                max(currency)              AS currency
           FROM purchase_log
          WHERE received_at >= $1
            AND topic IN ('orders/paid','orders/create')`,
        [since]
      );
      return result.rows[0];
    },

    async close() {
      await pool.end();
    },
  };
}
