import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import process from 'node:process';
import { createPool, createStore } from '../src/store.js';
import { toCsv, escapeCell } from '../src/csv.js';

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

let webhookSeq = 0;
async function log(order, topic = 'orders/paid') {
  const payload = { currency: 'USD', ...order };
  return store.record({
    webhookId: `wh-${webhookSeq++}`,
    topic,
    shopDomain: 'demo.myshopify.com',
    order: payload,
    rawBody: Buffer.from(JSON.stringify(payload)),
  });
}

const item = (title, quantity, price, extra = {}) => ({
  title,
  quantity,
  price,
  total_discount: '0.00',
  ...extra,
});

const ALL_TIME = new Date(0).toISOString();
const byName = (rows, name) => rows.find((row) => row.name === name);

test('csv escaping survives titles with commas, quotes and newlines', () => {
  assert.equal(escapeCell('Cap, Black'), '"Cap, Black"');
  assert.equal(escapeCell('6" Blade'), '"6"" Blade"');
  assert.equal(escapeCell('two\nlines'), '"two\nlines"');
  assert.equal(escapeCell('  padded  '), '"  padded  "');
  assert.equal(escapeCell('plain'), 'plain');
  assert.equal(escapeCell(null), '');

  const csv = toCsv([{ a: 'x,y', b: 1 }], ['a', 'b']);
  assert.equal(csv, 'a,b\r\n"x,y",1\r\n');
});

test('totals units and revenue per product', options, async () => {
  await log({ id: 1, name: '#1', total_price: '80.00', line_items: [item('Cap', 2, '20.00'), item('Notebook', 1, '40.00')] });
  await log({ id: 2, name: '#2', total_price: '20.00', line_items: [item('Cap', 1, '20.00')] });

  const rows = await store.productSales({ since: ALL_TIME });
  assert.equal(rows.length, 2);

  const cap = byName(rows, 'Cap');
  assert.equal(Number(cap.units), 3);
  assert.equal(Number(cap.gross), 60);
  assert.equal(Number(cap.net), 60);
  assert.equal(cap.orders, 2);

  assert.equal(rows[0].name, 'Cap', 'ordered by units sold');
});

test('an order logged as both create and paid is counted once', options, async () => {
  const order = { id: 77, name: '#77', total_price: '20.00', line_items: [item('Cap', 1, '20.00')] };
  await log(order, 'orders/create');
  await log(order, 'orders/paid');

  const { rows } = await pool.query('SELECT count(*)::int AS n FROM purchase_log');
  assert.equal(rows[0].n, 2, 'both deliveries are still recorded in the log');

  const sales = await store.productSales({ since: ALL_TIME });
  assert.equal(Number(byName(sales, 'Cap').units), 1, 'but the export counts the order once');

  const summary = await store.summary(ALL_TIME);
  assert.equal(summary.orders, 1);
  assert.equal(Number(summary.revenue), 20);
});

test('subtracts line-item discounts from net', options, async () => {
  await log({
    id: 3,
    name: '#3',
    total_price: '35.00',
    line_items: [item('Cap', 2, '20.00', { total_discount: '5.00' })],
  });

  const cap = byName(await store.productSales({ since: ALL_TIME }), 'Cap');
  assert.equal(Number(cap.gross), 40);
  assert.equal(Number(cap.discounts), 5);
  assert.equal(Number(cap.net), 35);
});

test('groups by vendor', options, async () => {
  await log({ id: 4, name: '#4', total_price: '60.00', line_items: [
    item('Cap', 1, '20.00', { vendor: 'Acme' }),
    item('Gloves', 1, '20.00', { vendor: 'Acme' }),
    item('Notebook', 1, '20.00', { vendor: 'Field Co' }),
  ]});

  const rows = await store.productSales({ since: ALL_TIME, groupBy: 'vendor' });
  assert.equal(rows.length, 2);
  assert.equal(Number(byName(rows, 'Acme').units), 2);
  assert.equal(Number(byName(rows, 'Field Co').units), 1);
});

test('items with no vendor are labelled, not dropped', options, async () => {
  await log({ id: 5, name: '#5', total_price: '20.00', line_items: [item('Cap', 1, '20.00')] });
  const rows = await store.productSales({ since: ALL_TIME, groupBy: 'vendor' });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].name, '(no vendor)');
});

test('carries vendor and sku on the product export', options, async () => {
  await log({ id: 6, name: '#6', total_price: '20.00', line_items: [
    item('Cap', 1, '20.00', { vendor: 'Acme', sku: 'CAP-BLK' }),
  ]});
  const cap = byName(await store.productSales({ since: ALL_TIME }), 'Cap');
  assert.equal(cap.vendor, 'Acme');
  assert.equal(cap.sku, 'CAP-BLK');
});

test('honours a date window', options, async () => {
  await log({ id: 7, name: '#7', total_price: '20.00', line_items: [item('Cap', 1, '20.00')] });
  await pool.query("UPDATE purchase_log SET received_at = now() - interval '40 days'");
  await log({ id: 8, name: '#8', total_price: '20.00', line_items: [item('Gloves', 1, '20.00')] });

  const recent = await store.productSales({
    since: new Date(Date.now() - 30 * 86_400_000).toISOString(),
  });
  assert.deepEqual(recent.map((row) => row.name), ['Gloves']);

  const everything = await store.productSales({ since: ALL_TIME });
  assert.equal(everything.length, 2);
});

test('excludes cancellations and refunds from sales', options, async () => {
  await log({ id: 9, name: '#9', total_price: '20.00', line_items: [item('Cap', 1, '20.00')] });
  await log({ id: 10, name: '#10', total_price: '99.00', line_items: [item('Ghost', 1, '99.00')] }, 'orders/cancelled');

  const rows = await store.productSales({ since: ALL_TIME });
  assert.deepEqual(rows.map((row) => row.name), ['Cap']);
});

test('an empty log exports nothing rather than failing', options, async () => {
  assert.deepEqual(await store.productSales({ since: ALL_TIME }), []);
  const summary = await store.summary(ALL_TIME);
  assert.equal(summary.orders, 0);
  assert.equal(Number(summary.revenue), 0);
});

test('rejects an unknown grouping', options, async () => {
  await assert.rejects(() => store.productSales({ since: ALL_TIME, groupBy: 'customers' }), /product.*vendor/);
});

test('handles an order with no line items', options, async () => {
  await log({ id: 11, name: '#11', total_price: '0.00' });
  assert.deepEqual(await store.productSales({ since: ALL_TIME }), []);
});
