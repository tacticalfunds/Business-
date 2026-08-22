import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import process from 'node:process';
import { createPool, createStore, orderIdFor, customerKeyFor, isOrderTopic } from '../src/store.js';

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
  await pool.query('TRUNCATE purchase_log, customers, command_log');
}, options);

after(async () => {
  if (pool) await pool.end();
}, options);

let seq = 0;
const record = (topic, payload) =>
  store.record({
    webhookId: `p-${seq++}`,
    topic,
    shopDomain: 'demo.myshopify.com',
    order: payload,
    rawBody: Buffer.from(JSON.stringify(payload)),
  });

const order = (overrides = {}) => ({
  id: 1000,
  name: '#1000',
  currency: 'USD',
  total_price: '50.00',
  email: 'jane@example.com',
  customer: { id: 55, first_name: 'Jane', last_name: 'Doe' },
  shipping_address: { city: 'Austin', province_code: 'TX', country_code: 'US' },
  line_items: [{ quantity: 1, title: 'Cap', price: '50.00', total_discount: '0.00' }],
  ...overrides,
});

test('order id comes from the right field per topic', () => {
  assert.equal(isOrderTopic('orders/paid'), true);
  assert.equal(isOrderTopic('refunds/create'), false);

  // An order carries its id in `id`...
  assert.equal(orderIdFor('orders/paid', { id: 42 }), 42);
  // ...but a refund's `id` is the refund, and the order is in order_id.
  assert.equal(orderIdFor('refunds/create', { id: 999, order_id: 42 }), 42);
  assert.equal(orderIdFor('disputes/create', { id: 7, order_id: 42 }), 42);
  // A customer webhook is about no order at all.
  assert.equal(orderIdFor('customers/create', { id: 55 }), null);
});

test('a refund is not filed under a nonexistent order', options, async () => {
  await record('refunds/create', { id: 999999, order_id: 1000, note: 'damaged' });
  const { rows } = await pool.query('SELECT order_id FROM purchase_log');
  assert.equal(Number(rows[0].order_id), 1000, 'the refund id must not become the order id');
});

test('non-order topics are logged without an order id', options, async () => {
  await record('customers/create', { id: 55, email: 'jane@example.com' });
  await record('inventory_levels/update', { inventory_item_id: 7, available: 2 });
  const { rows } = await pool.query('SELECT topic, order_id FROM purchase_log ORDER BY id');
  assert.deepEqual(rows.map((r) => r.order_id), [null, null]);
  assert.deepEqual(rows.map((r) => r.topic), ['customers/create', 'inventory_levels/update']);
});

test('customer key prefers the Shopify id, falls back to email', () => {
  assert.equal(customerKeyFor({ customer: { id: 55 }, email: 'a@b.com' }), 'id:55');
  assert.equal(customerKeyFor({ email: 'A@B.com' }), 'email:a@b.com');
  assert.equal(customerKeyFor({ customer: {} }), null);
});

test('builds a profile from an order', options, async () => {
  await record('orders/paid', order());
  await store.upsertCustomer({ shopDomain: 'demo.myshopify.com', order: order() });

  const found = await store.findCustomer('jane@example.com');
  assert.equal(found.first_name, 'Jane');
  assert.equal(found.city, 'Austin');
  assert.equal(Number(found.customer_id), 55);
  assert.equal(found.stats.orders, 1);
  assert.equal(Number(found.stats.spend), 50);
});

test('repeat orders update the profile without duplicating it', options, async () => {
  for (const [id, total] of [[1000, '50.00'], [1001, '75.00'], [1002, '25.00']]) {
    const payload = order({ id, name: `#${id}`, total_price: total });
    await record('orders/paid', payload);
    await store.upsertCustomer({ shopDomain: 'demo.myshopify.com', order: payload });
  }

  assert.equal(await store.customerCount(), 1);
  const found = await store.findCustomer('jane@example.com');
  assert.equal(found.stats.orders, 3);
  assert.equal(Number(found.stats.spend), 150);
});

test('a later order missing a name does not blank the profile', options, async () => {
  await store.upsertCustomer({ shopDomain: 'demo.myshopify.com', order: order() });
  await store.upsertCustomer({
    shopDomain: 'demo.myshopify.com',
    order: order({ customer: { id: 55 }, shipping_address: undefined }),
  });

  const found = await store.findCustomer('jane@example.com');
  assert.equal(found.first_name, 'Jane', 'kept the name we already had');
  assert.equal(found.city, 'Austin', 'kept the city we already had');
});

test('lifetime value is not inflated by a duplicated webhook', options, async () => {
  const payload = order();
  await record('orders/create', payload);
  await record('orders/paid', payload);
  await store.upsertCustomer({ shopDomain: 'demo.myshopify.com', order: payload });

  const found = await store.findCustomer('jane@example.com');
  assert.equal(found.stats.orders, 1, 'one order, logged twice');
  assert.equal(Number(found.stats.spend), 50);
});

test('finds a customer by Shopify id as well as email', options, async () => {
  await record('orders/paid', order());
  await store.upsertCustomer({ shopDomain: 'demo.myshopify.com', order: order() });
  assert.ok(await store.findCustomer('55'));
  assert.ok(await store.findCustomer('JANE@EXAMPLE.COM'), 'email match is case insensitive');
  assert.equal(await store.findCustomer('nobody@example.com'), null);
});

test('guest checkout with no customer record still gets a profile', options, async () => {
  const guest = order({ customer: undefined, email: 'guest@example.com' });
  await record('orders/paid', guest);
  await store.upsertCustomer({ shopDomain: 'demo.myshopify.com', order: guest });

  const found = await store.findCustomer('guest@example.com');
  assert.equal(found.customer_key, 'email:guest@example.com');
});

test('forgetting a customer removes them but keeps the sale', options, async () => {
  await record('orders/paid', order());
  await store.upsertCustomer({ shopDomain: 'demo.myshopify.com', order: order() });

  const before = await store.summary(new Date(0).toISOString());
  const result = await store.forgetCustomer('jane@example.com');

  assert.equal(result.removed, 1);
  assert.ok(result.scrubbed >= 1);
  assert.equal(await store.findCustomer('jane@example.com'), null);

  const after = await store.summary(new Date(0).toISOString());
  assert.equal(after.orders, before.orders, 'the order row survives');
  assert.equal(Number(after.revenue), Number(before.revenue), 'revenue is unchanged');

  const { rows } = await pool.query('SELECT payload, raw_body FROM purchase_log');
  assert.equal(rows[0].payload.email, undefined, 'personal fields are gone');
  assert.equal(rows[0].payload.customer, undefined);
  assert.equal(rows[0].payload.total_price, '50.00', 'commercial fields remain');
});

test('records command invocations, successes and failures', options, async () => {
  await store.logCommand({ command: 'diagnose', invoker: { id: '1', name: 'Sam' }, options: {}, ok: true, durationMs: 12 });
  await store.logCommand({ command: 'export', invoker: { id: '2', name: 'Alex' }, options: { days: 30 }, ok: false, error: 'boom', durationMs: 5 });

  const rows = await store.recentCommands();
  assert.equal(rows.length, 2);
  assert.equal(rows[0].command, 'export');
  assert.equal(rows[0].ok, false);
  assert.equal(rows[0].error, 'boom');
  assert.equal(rows[1].invoker, 'Sam');
});

test('reports the last thing received and counts per topic', options, async () => {
  assert.equal(await store.lastReceived(), null);

  await record('orders/paid', order());
  await record('refunds/create', { id: 5, order_id: 1000 });

  const last = await store.lastReceived();
  assert.equal(last.topic, 'refunds/create');

  const counts = await store.topicCounts(null);
  assert.deepEqual(counts.map((row) => row.topic).sort(), ['orders/paid', 'refunds/create']);
});

test('escalations can be opened and cleared', options, async () => {
  const { id } = await record('orders/paid', order());

  await store.escalate(id, { by: 'Sam', note: 'damaged' });
  assert.equal((await store.openEscalations()).length, 1);

  const resolved = await store.resolveEscalation(id, { by: 'Alex', note: 'replacement sent' });
  assert.ok(resolved);
  assert.equal((await store.openEscalations()).length, 0);
  assert.match(resolved.escalation_note, /damaged \| resolved by Alex: replacement sent/);
});

test('resolving something that was never escalated reports nothing to do', options, async () => {
  const { id } = await record('orders/paid', order());
  assert.equal(await store.resolveEscalation(id, { by: 'Sam' }), null);
});

test('the fulfillment type is stored with the order', options, async () => {
  await record('orders/paid', { ...order({ id: 2000 }), source_name: 'pos' });
  await record('orders/paid', {
    ...order({ id: 2001 }),
    shipping_address: { address1: '1 Main St', city: 'Austin', zip: '78701' },
    shipping_lines: [{ title: 'Standard' }],
  });

  const { rows } = await pool.query('SELECT order_id, fulfillment_type FROM purchase_log ORDER BY order_id');
  assert.equal(rows[0].fulfillment_type, 'pickup');
  assert.equal(rows[1].fulfillment_type, 'shipping');
});

test('non-order topics get no fulfillment type', options, async () => {
  await record('refunds/create', { id: 1, order_id: 2000 });
  const { rows } = await pool.query('SELECT fulfillment_type FROM purchase_log');
  assert.equal(rows[0].fulfillment_type, null, 'a refund has no fulfillment of its own');
});

test('splits orders and revenue by pickup vs shipping', options, async () => {
  await record('orders/paid', { ...order({ id: 3001, total_price: '10.00' }), source_name: 'pos' });
  await record('orders/paid', { ...order({ id: 3002, total_price: '20.00' }), source_name: 'pos' });
  await record('orders/paid', {
    ...order({ id: 3003, total_price: '30.00' }),
    shipping_address: { address1: '1 Main St', zip: '78701' },
  });

  const split = await store.fulfillmentSplit(new Date(0).toISOString());
  const byType = Object.fromEntries(split.map((row) => [row.type, row]));

  assert.equal(byType.pickup.orders, 2);
  assert.equal(Number(byType.pickup.revenue), 30);
  assert.equal(byType.shipping.orders, 1);
  assert.equal(Number(byType.shipping.revenue), 30);
});

test('an order logged twice is counted once in the split', options, async () => {
  const payload = { ...order({ id: 3100, total_price: '50.00' }), source_name: 'pos' };
  await record('orders/create', payload);
  await record('orders/paid', payload);

  const split = await store.fulfillmentSplit(new Date(0).toISOString());
  assert.equal(split.length, 1);
  assert.equal(split[0].orders, 1);
  assert.equal(Number(split[0].revenue), 50);
});
