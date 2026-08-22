import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import process from 'node:process';
import { createServer } from '../src/server.js';
import { signBody } from '../src/shopify.js';
import { createPool, createStore } from '../src/store.js';

const DATABASE_URL = process.env.TEST_DATABASE_URL;
const options = DATABASE_URL ? {} : { skip: 'TEST_DATABASE_URL not set' };

const SECRET = 'shpss_test_secret';
const config = {
  port: 0,
  path: '/webhooks/shopify',
  discordWebhookUrl: 'https://discord.com/api/webhooks/1/token',
  shopifyWebhookSecret: SECRET,
  shopDomain: 'demo.myshopify.com',
  showCustomer: true,
  maxLineItems: 10,
  mentionRoleId: '',
  batchThreshold: 10,
};

const quiet = { info() {}, warn() {}, error() {} };
const delivered = [];

let pool;
let store;
let server;
let base;

before(async () => {
  if (!DATABASE_URL) return;
  pool = createPool({ databaseUrl: DATABASE_URL, databaseSsl: false });
  store = createStore(pool);
  await store.migrate();

  server = createServer(config, {
    store,
    log: quiet,
    send: async (_url, message) => {
      delivered.push(message);
      return true;
    },
  });
  await new Promise((resolve) => server.listen(0, resolve));
  base = `http://127.0.0.1:${server.address().port}`;
}, options);

beforeEach(async () => {
  if (!DATABASE_URL) return;
  delivered.length = 0;
  await pool.query('TRUNCATE purchase_log');
}, options);

after(async () => {
  if (server) server.close();
  if (pool) await pool.end();
}, options);

function post(body, headers = {}) {
  const raw = Buffer.from(JSON.stringify(body));
  return fetch(`${base}/webhooks/shopify`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-shopify-topic': 'orders/paid',
      'x-shopify-shop-domain': 'demo.myshopify.com',
      'x-shopify-hmac-sha256': signBody(raw, SECRET),
      ...headers,
    },
    body: raw,
  });
}

const order = (overrides = {}) => ({
  id: 1,
  name: '#1001',
  total_price: '10.00',
  currency: 'USD',
  line_items: [{ quantity: 1, title: 'Cap', price: '10.00' }],
  ...overrides,
});

const rowCount = async () => {
  const { rows } = await pool.query('SELECT count(*)::int AS n FROM purchase_log');
  return rows[0].n;
};

test('health check reports queue depth', options, async () => {
  const response = await fetch(`${base}/health`);
  assert.equal(response.status, 200);
  assert.match(await response.text(), /^ok queue=\d+$/);
});

test('records the purchase and notifies Discord', options, async () => {
  const response = await post(order(), { 'x-shopify-webhook-id': 'wh-1' });
  assert.equal(response.status, 200);

  await server.queue.idle();
  assert.equal(await rowCount(), 1);
  assert.equal(delivered.length, 1);
  assert.match(delivered[0].embeds[0].title, /^Order paid #1001 · /);
});

test('marks the row notified once Discord accepts it', options, async () => {
  await post(order(), { 'x-shopify-webhook-id': 'wh-notified' });
  await server.queue.idle();

  const { rows } = await pool.query('SELECT notified_at FROM purchase_log');
  assert.ok(rows[0].notified_at, 'notified_at is set after successful delivery');
});

test('rejects an unsigned request and records nothing', options, async () => {
  const response = await fetch(`${base}/webhooks/shopify`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(order()),
  });
  assert.equal(response.status, 401);
  assert.equal(await rowCount(), 0);
  assert.equal(delivered.length, 0);
});

test('rejects an unexpected shop domain', options, async () => {
  const response = await post(order(), { 'x-shopify-shop-domain': 'attacker.myshopify.com' });
  assert.equal(response.status, 401);
  assert.equal(await rowCount(), 0);
});

test('a retried delivery is stored once and announced once', options, async () => {
  await post(order(), { 'x-shopify-webhook-id': 'wh-retry' });
  await post(order(), { 'x-shopify-webhook-id': 'wh-retry' });
  await server.queue.idle();

  assert.equal(await rowCount(), 1);
  assert.equal(delivered.length, 1);
});

test('asks Shopify to retry when the purchase cannot be recorded', options, async () => {
  const failing = createServer(config, {
    store: {
      record: async () => { throw new Error('database is down'); },
      markNotified: async () => {},
    },
    log: quiet,
    send: async () => { throw new Error('should never be reached'); },
  });
  await new Promise((resolve) => failing.listen(0, resolve));
  const failingBase = `http://127.0.0.1:${failing.address().port}`;

  const raw = Buffer.from(JSON.stringify(order()));
  const response = await fetch(`${failingBase}/webhooks/shopify`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-shopify-topic': 'orders/paid',
      'x-shopify-shop-domain': 'demo.myshopify.com',
      'x-shopify-hmac-sha256': signBody(raw, SECRET),
    },
    body: raw,
  });

  // A 500 keeps the delivery in Shopify's retry queue; a 200 would lose it.
  assert.equal(response.status, 500);
  failing.close();
});

test('collapses a burst into a single summary message', options, async () => {
  // Batching triggers on queue depth, so the backlog has to actually exist.
  // Hold the first delivery open until every order has been posted, which is
  // what a slow Discord response does during a real product drop.
  const sent = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let first = true;

  const bursty = createServer(config, {
    store,
    log: quiet,
    send: async (_url, message) => {
      sent.push(message);
      if (first) {
        first = false;
        await gate;
      }
      return true;
    },
  });
  await new Promise((resolve) => bursty.listen(0, resolve));
  const burstyBase = `http://127.0.0.1:${bursty.address().port}`;

  await Promise.all(
    Array.from({ length: 25 }, (_, i) => {
      const raw = Buffer.from(JSON.stringify(order({ id: i, name: `#${2000 + i}` })));
      return fetch(`${burstyBase}/webhooks/shopify`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-shopify-topic': 'orders/paid',
          'x-shopify-shop-domain': 'demo.myshopify.com',
          'x-shopify-webhook-id': `burst-${i}`,
          'x-shopify-hmac-sha256': signBody(raw, SECRET),
        },
        body: raw,
      });
    })
  );

  release();
  await bursty.queue.idle();
  bursty.close();

  assert.equal(await rowCount(), 25, 'every order is recorded regardless of batching');

  const batch = sent.find((message) => /^\d+ orders$/.test(message.embeds[0].title));
  assert.ok(batch, 'a summary message was sent');
  assert.ok(sent.length < 25, `expected fewer messages than orders, got ${sent.length}`);
  assert.equal(
    Number(batch.embeds[0].fields.find((f) => f.name === 'Orders').value) + 1,
    25,
    'the summary covers every order except the one already in flight'
  );
});

test('unknown paths and methods are refused', options, async () => {
  assert.equal((await fetch(`${base}/nope`)).status, 404);
  assert.equal((await fetch(`${base}/webhooks/shopify`)).status, 405);
});
