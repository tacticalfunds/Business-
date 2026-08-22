import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import process from 'node:process';
import { createPool, createStore } from '../src/store.js';
import { COMMANDS } from '../src/commands.js';
import { buildSampleOrder } from '../src/sample-order.js';

const DATABASE_URL = process.env.TEST_DATABASE_URL;
const options = DATABASE_URL ? {} : { skip: 'TEST_DATABASE_URL not set' };

const config = { shopDomain: 'demo.myshopify.com', showCustomer: true, maxLineItems: 10, mentionRoleId: '', escalationRoleId: '' };
let pool;
let store;
let pushed;

before(async () => {
  if (!DATABASE_URL) return;
  pool = createPool({ databaseUrl: DATABASE_URL, databaseSsl: false });
  store = createStore(pool);
  await store.migrate();
}, options);

beforeEach(async () => {
  if (!DATABASE_URL) return;
  await pool.query('TRUNCATE purchase_log, customers, command_log');
  pushed = [];
}, options);

after(async () => { if (pool) await pool.end(); }, options);

const queue = { depth: 0, dropped: 0, push: (item) => pushed.push(item) };
const run = (name, extra = {}) =>
  COMMANDS[name]({ store, config, queue, options: {}, invoker: { id: '1', name: 'Sam' }, ...extra });

const field = (m, n) => m.embeds[0].fields.find((f) => f.name === n);

let seq = 0;
const realOrder = (overrides = {}) => {
  const order = {
    id: 500 + seq, name: `#${500 + seq}`, currency: 'USD', total_price: '100.00',
    shipping_lines: [{ title: 'Standard' }],
    shipping_address: { address1: '1 Main St', city: 'Austin', zip: '78701' },
    line_items: [{ quantity: 1, title: 'Cap', price: '100.00', total_discount: '0.00', requires_shipping: true }],
    ...overrides,
  };
  seq += 1;
  return store.record({
    webhookId: `r-${seq}`, topic: 'orders/paid', shopDomain: 'demo.myshopify.com',
    order, rawBody: Buffer.from(JSON.stringify(order)),
  });
};

test('the sample order looks like a real Shopify payload', () => {
  const shipping = buildSampleOrder();
  assert.ok(shipping.shipping_address.address1, 'has a street');
  assert.ok(shipping.shipping_address.zip, 'has a postcode');
  assert.ok(shipping.line_items[0].sku, 'has a SKU');
  assert.equal(shipping.line_items[0].requires_shipping, true);

  const onSite = buildSampleOrder({ onSite: true });
  assert.equal(onSite.source_name, 'pos');
  assert.equal(onSite.shipping_address, undefined, 'an on-site order has nowhere to post to');
});

test('two test orders never share an id', () => {
  const ids = new Set(Array.from({ length: 50 }, () => buildSampleOrder().id));
  assert.equal(ids.size, 50);
});

test('/test_order records the order and sends it through the queue', options, async () => {
  const message = await run('test_order');
  assert.match(message.embeds[0].title, /Test order sent/);
  assert.equal(field(message, 'Type').value, 'Shipping');
  assert.equal(pushed.length, 1, 'went through the real delivery queue');

  const { rows } = await pool.query('SELECT is_test, fulfillment_type FROM purchase_log');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].is_test, true);
  assert.equal(rows[0].fulfillment_type, 'shipping');
});

test('/test_order onsite produces a pickup', options, async () => {
  const message = await run('test_order', { options: { type: 'onsite' } });
  assert.equal(field(message, 'Type').value, 'On site');
  const { rows } = await pool.query('SELECT fulfillment_type FROM purchase_log');
  assert.equal(rows[0].fulfillment_type, 'pickup');
});

test('test orders never reach revenue, the split, or exports', options, async () => {
  await realOrder({ total_price: '100.00' });
  await run('test_order');
  await run('test_order');

  const since = new Date(0).toISOString();
  const summary = await store.summary(since);
  assert.equal(summary.orders, 1, 'only the real order counts');
  assert.equal(Number(summary.revenue), 100);

  const split = await store.fulfillmentSplit(since);
  assert.equal(split.reduce((n, r) => n + r.orders, 0), 1);

  const sales = await store.productSales({ since });
  assert.equal(sales.reduce((n, r) => n + Number(r.units), 0), 1);

  const ledger = await store.ordersAfter({ since });
  assert.equal(ledger.length, 1, 'the ledger export excludes tests too');
});

test('/last_received ignores test orders — they prove nothing about Shopify', options, async () => {
  await run('test_order');
  assert.equal(await store.lastReceived(), null, 'a self-made order is not Shopify reaching us');

  await realOrder();
  assert.ok(await store.lastReceived());
});

test('/clear_tests removes tests and leaves real orders alone', options, async () => {
  await realOrder();
  await run('test_order');
  await run('test_order');
  assert.equal(await store.testCount(), 2);

  const message = await run('clear_tests');
  assert.match(message.embeds[0].title, /Removed 2 test orders/);
  assert.equal(await store.testCount(), 0);

  const { rows } = await pool.query('SELECT count(*)::int AS n FROM purchase_log');
  assert.equal(rows[0].n, 1, 'the real order survives');
});

test('/clear_tests says so when there is nothing to clear', options, async () => {
  const message = await run('clear_tests');
  assert.match(message.embeds[0].title, /No test orders/);
});

test('/ship marks an order shipped and records who did it', options, async () => {
  const { id } = await realOrder({ id: 700, name: '#700' });

  const message = await run('ship', { options: { order_number: '700', tracking: '1Z999AA10123456784' } });
  assert.equal(message.embeds[0].title, 'Order shipped');
  assert.equal(field(message, 'Shipped by').value, 'Sam');
  assert.equal(field(message, 'Tracking').value, '1Z999AA10123456784');

  const { rows } = await pool.query('SELECT shipped_by, tracking_number FROM purchase_log WHERE id = $1', [id]);
  assert.equal(rows[0].shipped_by, 'Sam');
  assert.equal(rows[0].tracking_number, '1Z999AA10123456784');
});

test('/ship is announced publicly — the team needs to know', options, async () => {
  await realOrder({ id: 701, name: '#701' });
  const message = await run('ship', { options: { order_number: '701' } });
  assert.equal(message.flags, undefined, 'not ephemeral');
});

test('/ship refuses an order that was collected on site', options, async () => {
  await realOrder({ id: 702, name: '#702', source_name: 'pos', shipping_address: undefined, shipping_lines: [] });
  const message = await run('ship', { options: { order_number: '702' } });
  assert.match(message.embeds[0].title, /collected on site/);

  const { rows } = await pool.query('SELECT shipped_at FROM purchase_log WHERE order_id = 702');
  assert.equal(rows[0].shipped_at, null, 'nothing was marked');
});

test('/ship twice reports it was already shipped', options, async () => {
  await realOrder({ id: 703, name: '#703' });
  await run('ship', { options: { order_number: '703' } });
  const second = await run('ship', { options: { order_number: '703' } });
  assert.match(second.embeds[0].title, /already marked shipped/);
});

test('/ship reports a miss', options, async () => {
  const message = await run('ship', { options: { order_number: '9999' } });
  assert.match(message.embeds[0].title, /No order matching/);
});

test('the packing queue lists unshipped shipping orders, oldest first', options, async () => {
  const a = await realOrder({ id: 800, name: '#800' });
  await realOrder({ id: 801, name: '#801' });
  await realOrder({ id: 802, name: '#802', source_name: 'pos', shipping_address: undefined, shipping_lines: [] });

  let waiting = await store.unshipped();
  assert.deepEqual(waiting.map((r) => r.order_name), ['#800', '#801'], 'on-site orders are not in the packing queue');

  await store.markShipped(a.id, { by: 'Sam' });
  waiting = await store.unshipped();
  assert.deepEqual(waiting.map((r) => r.order_name), ['#801']);
});

test('/view_queue shows what is waiting to ship', options, async () => {
  await realOrder({ id: 900, name: '#900' });
  const message = await run('view_queue');
  assert.match(field(message, 'Waiting to ship').value, /#900/);
});
