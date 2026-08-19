import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import process from 'node:process';
import { createPool, createStore } from '../src/store.js';
import { COMMANDS } from '../src/commands.js';
import { EPHEMERAL } from '../src/interactions.js';

const DATABASE_URL = process.env.TEST_DATABASE_URL;
const options = DATABASE_URL ? {} : { skip: 'TEST_DATABASE_URL not set' };

const config = {
  shopDomain: 'demo.myshopify.com',
  showCustomer: true,
  maxLineItems: 10,
  mentionRoleId: '',
  escalationRoleId: '',
};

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

let seq = 0;
async function log(order, topic = 'orders/paid') {
  const payload = { currency: 'USD', ...order };
  return store.record({
    webhookId: `c-${seq++}`,
    topic,
    shopDomain: 'demo.myshopify.com',
    order: payload,
    rawBody: Buffer.from(JSON.stringify(payload)),
  });
}

const item = (title, quantity, price, extra = {}) => ({
  title, quantity, price, total_discount: '0.00', ...extra,
});

const run = (name, extra = {}) =>
  COMMANDS[name]({
    store,
    config,
    queue: { depth: 0, dropped: 0 },
    options: {},
    invoker: { id: '1', name: 'Sam' },
    ...extra,
  });

const field = (message, name) => message.embeds[0].fields.find((f) => f.name === name);

test('/daily_summary reports orders, revenue and best sellers', options, async () => {
  await log({ id: 1, name: '#1', total_price: '60.00', line_items: [item('Cap', 3, '20.00')] });
  await log({ id: 2, name: '#2', total_price: '40.00', line_items: [item('Notebook', 1, '40.00')] });

  const message = await run('daily_summary');
  assert.equal(field(message, 'Orders').value, '2');
  assert.equal(field(message, 'Revenue').value, '$100.00');
  assert.equal(field(message, 'Average').value, '$50.00');
  assert.match(field(message, 'Best sellers').value, /3 × Cap/);
});

test('/daily_summary says so when nothing has sold', options, async () => {
  const message = await run('daily_summary');
  assert.match(message.embeds[0].description, /No orders recorded yet today/);
});

test('/daily_summary counts an order logged twice only once', options, async () => {
  const order = { id: 5, name: '#5', total_price: '50.00', line_items: [item('Cap', 1, '50.00')] };
  await log(order, 'orders/create');
  await log(order, 'orders/paid');

  const message = await run('daily_summary');
  assert.equal(field(message, 'Orders').value, '1');
  assert.equal(field(message, 'Revenue').value, '$50.00');
});

test('/search_order finds an order by number, with or without #', options, async () => {
  await log({ id: 900, name: '#1042', total_price: '128.50', line_items: [item('Cap', 2, '64.25')] });

  for (const query of ['1042', '#1042', '900']) {
    const message = await run('search_order', { options: { order_number: query } });
    assert.match(message.embeds[0].title, /#1042/, `query "${query}" found the order`);
    assert.equal(field(message, 'Total').value, '$128.50');
  }
});

test('/search_order reports a miss privately', options, async () => {
  const message = await run('search_order', { options: { order_number: '9999' } });
  assert.equal(message.flags, EPHEMERAL);
  assert.match(message.embeds[0].title, /No order matching "9999"/);
});

test('/search_order shows whether the order was announced', options, async () => {
  const { id } = await log({ id: 3, name: '#3', total_price: '10.00', line_items: [item('Cap', 1, '10.00')] });

  let message = await run('search_order', { options: { order_number: '3' } });
  assert.equal(field(message, 'Announced').value, 'not yet');

  await store.markNotified(id);
  message = await run('search_order', { options: { order_number: '3' } });
  assert.match(field(message, 'Announced').value, /^<t:\d+:R>$/);
});

test('/export attaches a CSV', options, async () => {
  await log({ id: 4, name: '#4', total_price: '40.00', line_items: [
    item('Cap', 2, '20.00', { vendor: 'Acme', sku: 'CAP-1' }),
  ]});

  const result = await run('export');
  assert.equal(result.file.contentType, 'text/csv');
  assert.match(result.file.filename, /^sellers-by-product-\d{4}-\d{2}-\d{2}\.csv$/);
  assert.match(result.file.content, /^product,vendor,sku,units,/);
  assert.match(result.file.content, /Cap,Acme,CAP-1,2,40\.00/);
  assert.equal(field(result.message, 'Units').value, '2');
});

test('/export can group by vendor', options, async () => {
  await log({ id: 6, name: '#6', total_price: '40.00', line_items: [
    item('Cap', 1, '20.00', { vendor: 'Acme' }),
    item('Gloves', 1, '20.00', { vendor: 'Acme' }),
  ]});

  const result = await run('export', { options: { group_by: 'vendor' } });
  assert.match(result.file.filename, /by-vendor/);
  assert.match(result.file.content, /^vendor,units,/);
  assert.match(result.file.content, /Acme,2,/);
});

test('/export honours the days window', options, async () => {
  await log({ id: 7, name: '#7', total_price: '10.00', line_items: [item('Old', 1, '10.00')] });
  await pool.query("UPDATE purchase_log SET received_at = now() - interval '90 days'");
  await log({ id: 8, name: '#8', total_price: '10.00', line_items: [item('New', 1, '10.00')] });

  const result = await run('export', { options: { days: 30 } });
  assert.match(result.file.content, /New/);
  assert.doesNotMatch(result.file.content, /Old/);
});

test('/export says so when there is nothing to export', options, async () => {
  const result = await run('export');
  assert.equal(result.flags, EPHEMERAL);
  assert.match(result.embeds[0].title, /Nothing to export/);
});

test('/view_queue reports depth, pending and escalations', options, async () => {
  const { id } = await log({ id: 9, name: '#9', total_price: '10.00', line_items: [item('Cap', 1, '10.00')] });

  let message = await run('view_queue', { queue: { depth: 3, dropped: 1 } });
  assert.equal(message.flags, EPHEMERAL);
  assert.equal(field(message, 'In delivery queue').value, '3');
  assert.equal(field(message, 'Recorded, not announced').value, '1');
  assert.equal(field(message, 'Dropped this run').value, '1');

  await store.markNotified(id);
  message = await run('view_queue');
  assert.equal(message.embeds[0].title, 'Queue clear');
});

test('/escalate_order flags the order and records who raised it', options, async () => {
  await log({ id: 10, name: '#1050', total_price: '250.00', line_items: [item('Blade', 1, '250.00')] });

  const message = await run('escalate_order', {
    options: { order_number: '1050', reason: 'customer reports damage' },
  });

  assert.equal(message.embeds[0].title, 'Order escalated');
  assert.equal(field(message, 'Order').value, '#1050');
  assert.equal(field(message, 'Raised by').value, 'Sam');
  assert.equal(field(message, 'Reason').value, 'customer reports damage');

  const rows = await store.escalations();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].escalated_by, 'Sam');
  assert.equal(rows[0].escalation_note, 'customer reports damage');
});

test('/escalate_order pings the escalation role when one is set', options, async () => {
  await log({ id: 11, name: '#11', total_price: '10.00', line_items: [item('Cap', 1, '10.00')] });

  const message = await COMMANDS.escalate_order({
    store,
    config: { ...config, escalationRoleId: '555' },
    options: { order_number: '11' },
    invoker: { id: '1', name: 'Sam' },
  });

  assert.equal(message.content, '<@&555>');
  assert.deepEqual(message.allowed_mentions, { parse: [], roles: ['555'] });
});

test('/escalate_order reports a miss instead of flagging nothing', options, async () => {
  const message = await run('escalate_order', { options: { order_number: '404' } });
  assert.equal(message.flags, EPHEMERAL);
  assert.equal((await store.escalations()).length, 0);
});

test('an escalated order shows as escalated in /search_order', options, async () => {
  await log({ id: 12, name: '#12', total_price: '10.00', line_items: [item('Cap', 1, '10.00')] });
  await run('escalate_order', { options: { order_number: '12', reason: 'fraud check' } });

  const message = await run('search_order', { options: { order_number: '12' } });
  assert.match(field(message, 'Escalated').value, /by Sam — fraud check/);
});

test('/search_order finds an order by its reference code', options, async () => {
  const { reference } = await log({
    id: 5678901234567,
    name: '#1042',
    total_price: '128.50',
    line_items: [item('Cap', 1, '128.50')],
  });

  assert.match(reference, /^[A-Z]\d\d[A-Z]{2}$/);

  const message = await run('search_order', { options: { order_number: reference } });
  assert.match(message.embeds[0].title, /#1042/);

  const lower = await run('search_order', { options: { order_number: reference.toLowerCase() } });
  assert.match(lower.embeds[0].title, /#1042/, 'lookup is case insensitive');
});

test('both deliveries of one order share a reference code', options, async () => {
  const order = { id: 4242, name: '#4242', total_price: '10.00', line_items: [item('Cap', 1, '10.00')] };
  const created = await log(order, 'orders/create');
  const paid = await log(order, 'orders/paid');

  assert.equal(created.reference, paid.reference);

  const message = await run('search_order', { options: { order_number: created.reference } });
  assert.match(message.embeds[0].title, /Order paid/, 'prefers the paid delivery');
});

test('the notification carries the reference code', options, async () => {
  await log({ id: 777, name: '#777', total_price: '10.00', line_items: [item('Cap', 1, '10.00')] });
  const message = await run('search_order', { options: { order_number: '777' } });
  assert.match(field(message, 'Ref').value, /^`[A-Z]\d\d[A-Z]{2}`$/);
});
