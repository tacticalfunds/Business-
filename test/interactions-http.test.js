import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import process from 'node:process';
import { createServer } from '../src/server.js';
import { createPool, createStore } from '../src/store.js';

const DATABASE_URL = process.env.TEST_DATABASE_URL;
const options = DATABASE_URL ? {} : { skip: 'TEST_DATABASE_URL not set' };

const keyPair = crypto.generateKeyPairSync('ed25519');
const publicHex = keyPair.publicKey.export({ type: 'spki', format: 'der' }).subarray(12).toString('hex');

const config = {
  port: 0,
  path: '/webhooks/shopify',
  interactionsPath: '/interactions',
  discordWebhookUrl: 'https://discord.com/api/webhooks/1/token',
  shopifyWebhookSecret: 'secret',
  shopDomain: 'demo.myshopify.com',
  showCustomer: true,
  maxLineItems: 10,
  mentionRoleId: '',
  escalationRoleId: '',
  batchThreshold: 10,
  discordApplicationId: '123',
  discordPublicKey: publicHex,
};

const quiet = { info() {}, warn() {}, error() {} };
let pool;
let store;
let server;
let base;

before(async () => {
  if (!DATABASE_URL) return;
  pool = createPool({ databaseUrl: DATABASE_URL, databaseSsl: false });
  store = createStore(pool);
  await store.migrate();
  server = createServer(config, { store, log: quiet, send: async () => true });
  await new Promise((resolve) => server.listen(0, resolve));
  base = `http://127.0.0.1:${server.address().port}`;
}, options);

beforeEach(async () => {
  if (!DATABASE_URL) return;
  await pool.query('TRUNCATE purchase_log');
}, options);

after(async () => {
  if (server) server.close();
  if (pool) await pool.end();
}, options);

function post(payload, { signed = true } = {}) {
  const body = Buffer.from(JSON.stringify(payload));
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = signed
    ? crypto.sign(null, Buffer.concat([Buffer.from(timestamp), body]), keyPair.privateKey).toString('hex')
    : 'ab'.repeat(32);

  return fetch(`${base}/interactions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-signature-ed25519': signature,
      'x-signature-timestamp': timestamp,
    },
    body,
  });
}

test('answers Discord\'s PING with a PONG', options, async () => {
  const response = await post({ type: 1 });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { type: 1 });
});

test('rejects an invalid signature with 401', options, async () => {
  // Discord probes new endpoints with bad signatures and refuses to enable
  // the endpoint unless they are rejected.
  const response = await post({ type: 1 }, { signed: false });
  assert.equal(response.status, 401);
});

test('rejects a request with no signature headers', options, async () => {
  const response = await fetch(`${base}/interactions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 1 }),
  });
  assert.equal(response.status, 401);
});

test('acknowledges a command within Discord\'s window', options, async () => {
  const started = Date.now();
  const response = await post({
    type: 2,
    token: 'interaction-token',
    data: { name: 'daily_summary' },
    member: { user: { id: '1', username: 'sam' } },
  });

  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.type, 5, 'deferred, so the handler has 15 minutes to answer');
  assert.ok(Date.now() - started < 3000, 'acknowledged inside the 3 second limit');
});

test('marks ops commands ephemeral when deferring', options, async () => {
  const response = await post({
    type: 2,
    token: 't',
    data: { name: 'view_queue' },
    member: { user: { id: '1', username: 'sam' } },
  });
  const body = await response.json();
  assert.equal(body.data.flags, 64);
});

test('GET on the interactions path is refused', options, async () => {
  assert.equal((await fetch(`${base}/interactions`)).status, 405);
});

test('the endpoint is disabled when no public key is configured', options, async () => {
  const bare = createServer({ ...config, discordPublicKey: '' }, { store, log: quiet, send: async () => true });
  await new Promise((resolve) => bare.listen(0, resolve));
  const response = await fetch(`http://127.0.0.1:${bare.address().port}/interactions`, {
    method: 'POST',
    body: '{}',
  });
  assert.equal(response.status, 404);
  bare.close();
});

test('order webhooks still work alongside the commands endpoint', options, async () => {
  const { signBody } = await import('../src/shopify.js');
  const order = { id: 1, name: '#1', total_price: '10.00', currency: 'USD' };
  const raw = Buffer.from(JSON.stringify(order));
  const response = await fetch(`${base}/webhooks/shopify`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-shopify-topic': 'orders/paid',
      'x-shopify-shop-domain': 'demo.myshopify.com',
      'x-shopify-hmac-sha256': signBody(raw, 'secret'),
    },
    body: raw,
  });
  assert.equal(response.status, 200);
});
