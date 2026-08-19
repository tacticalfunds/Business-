import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from '../src/server.js';
import { signBody } from '../src/shopify.js';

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
};

const quietLog = { info() {}, warn() {}, error() {} };
const delivered = [];
let server;
let base;

before(async () => {
  server = createServer(config, {
    log: quietLog,
    send: async (_url, message) => {
      delivered.push(message);
      return true;
    },
  });
  await new Promise((resolve) => server.listen(0, resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => server.close());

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

// Discord is posted to after the 200 is sent, so give the microtask a beat.
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

test('health check responds', async () => {
  const response = await fetch(`${base}/health`);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'ok');
});

test('accepts a signed order and forwards it to Discord', async () => {
  delivered.length = 0;
  const response = await post({ id: 1, name: '#1001', total_price: '10.00', currency: 'USD' }, {
    'x-shopify-webhook-id': 'wh-1',
  });
  assert.equal(response.status, 200);
  await settle();
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].embeds[0].title, 'Order paid #1001');
});

test('rejects an unsigned request without notifying Discord', async () => {
  delivered.length = 0;
  const response = await fetch(`${base}/webhooks/shopify`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 2 }),
  });
  assert.equal(response.status, 401);
  await settle();
  assert.equal(delivered.length, 0);
});

test('rejects a request from an unexpected shop domain', async () => {
  delivered.length = 0;
  const response = await post({ id: 3 }, { 'x-shopify-shop-domain': 'attacker.myshopify.com' });
  assert.equal(response.status, 401);
  await settle();
  assert.equal(delivered.length, 0);
});

test('ignores a retried delivery of the same webhook id', async () => {
  delivered.length = 0;
  const order = { id: 4, name: '#1004', total_price: '20.00', currency: 'USD' };
  await post(order, { 'x-shopify-webhook-id': 'wh-retry' });
  await post(order, { 'x-shopify-webhook-id': 'wh-retry' });
  await settle();
  assert.equal(delivered.length, 1);
});

test('unknown paths and methods are refused', async () => {
  assert.equal((await fetch(`${base}/nope`)).status, 404);
  assert.equal((await fetch(`${base}/webhooks/shopify`)).status, 405);
});
