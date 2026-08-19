import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import process from 'node:process';
import { createPool, createStore } from '../src/store.js';

const DATABASE_URL = process.env.TEST_DATABASE_URL;
const options = DATABASE_URL ? {} : { skip: 'TEST_DATABASE_URL not set' };

let pool;
let store;

before(async () => {
  if (!DATABASE_URL) return;
  pool = createPool({ databaseUrl: DATABASE_URL, databaseSsl: false });
  store = createStore(pool);
  await store.migrate();
}, options);

beforeEach(async () => {
  if (!DATABASE_URL) return;
  await pool.query('TRUNCATE purchase_log');
}, options);

after(async () => {
  if (pool) await pool.end();
}, options);

const delivery = (overrides = {}) => {
  const order = {
    id: 5001,
    name: '#1001',
    total_price: '128.50',
    currency: 'USD',
    created_at: '2026-08-19T12:00:00Z',
    line_items: [{ quantity: 2, title: 'Cap', price: '64.25' }],
    ...overrides.order,
  };
  return {
    webhookId: overrides.webhookId ?? 'wh-1',
    topic: overrides.topic ?? 'orders/paid',
    shopDomain: 'demo.myshopify.com',
    order,
    rawBody: Buffer.from(JSON.stringify(order)),
  };
};

test('migrate is idempotent', options, async () => {
  await store.migrate();
  await store.migrate();
});

test('records a purchase and returns its row id', options, async () => {
  const result = await store.record(delivery());
  assert.equal(result.stored, true);
  assert.ok(result.id > 0);

  const { rows } = await pool.query('SELECT * FROM purchase_log');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].order_name, '#1001');
  assert.equal(rows[0].total_price, '128.50');
  assert.equal(rows[0].topic, 'orders/paid');
  assert.equal(rows[0].payload.line_items[0].title, 'Cap');
});

test('stores the raw body verbatim for audit', options, async () => {
  const item = delivery();
  await store.record(item);
  const { rows } = await pool.query('SELECT raw_body FROM purchase_log');
  assert.equal(rows[0].raw_body, item.rawBody.toString('utf8'));
});

test('a retried delivery is recorded once and reported as duplicate', options, async () => {
  const first = await store.record(delivery({ webhookId: 'wh-retry' }));
  const second = await store.record(delivery({ webhookId: 'wh-retry' }));

  assert.equal(first.stored, true);
  assert.equal(second.stored, false);
  assert.equal(second.id, null);

  const { rows } = await pool.query('SELECT count(*)::int AS n FROM purchase_log');
  assert.equal(rows[0].n, 1);
});

test('dedupe survives a restart, unlike an in-memory cache', options, async () => {
  await store.record(delivery({ webhookId: 'wh-persist' }));

  // A brand new pool and store, as though the process had been redeployed.
  const secondPool = createPool({ databaseUrl: DATABASE_URL, databaseSsl: false });
  const secondStore = createStore(secondPool);
  const result = await secondStore.record(delivery({ webhookId: 'wh-persist' }));
  await secondPool.end();

  assert.equal(result.stored, false);
});

test('deliveries with no webhook id are all kept', options, async () => {
  await store.record(delivery({ webhookId: '' }));
  await store.record(delivery({ webhookId: '' }));
  const { rows } = await pool.query('SELECT count(*)::int AS n FROM purchase_log');
  assert.equal(rows[0].n, 2, 'null webhook_id must not collide under the unique index');
});

test('handles a sparse payload without losing the row', options, async () => {
  const order = { id: null };
  const result = await store.record({
    webhookId: 'wh-sparse',
    topic: 'orders/create',
    shopDomain: '',
    order,
    rawBody: Buffer.from(JSON.stringify(order)),
  });
  assert.equal(result.stored, true);

  const { rows } = await pool.query('SELECT total_price, order_id FROM purchase_log');
  assert.equal(rows[0].total_price, null);
  assert.equal(rows[0].order_id, null);
});

test('tracks which rows have been announced', options, async () => {
  const { id } = await store.record(delivery({ webhookId: 'wh-notify' }));
  assert.equal((await store.unnotified()).length, 1);

  await store.markNotified(id);
  assert.equal((await store.unnotified()).length, 0);
});

test('summarises revenue over a window', options, async () => {
  // Distinct order ids: summary() de-duplicates by order, so reusing one id
  // across three fixtures would collapse them into a single order.
  await store.record(delivery({ webhookId: 'a', order: { id: 1, total_price: '10.00' } }));
  await store.record(delivery({ webhookId: 'b', order: { id: 2, total_price: '20.50' } }));
  await store.record(delivery({ webhookId: 'c', topic: 'orders/cancelled', order: { id: 3, total_price: '99.00' } }));

  const summary = await store.summary(new Date(Date.now() - 60_000).toISOString());
  assert.equal(summary.orders, 2, 'cancellations are not revenue');
  assert.equal(Number(summary.revenue), 30.5);
});
