import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ledgerRows, LEDGER_COLUMNS, csvHeader, csvRow, textBlock } from '../src/ledger.js';

const row = (overrides = {}) => ({
  id: 1,
  order_id: 4000,
  order_name: '#4000',
  reference_code: 'U59EM',
  topic: 'orders/paid',
  shop_domain: 'demo.myshopify.com',
  total_price: '97.00',
  currency: 'USD',
  received_at: '2026-08-19T14:02:11.000Z',
  payload: {
    id: 4000,
    name: '#4000',
    currency: 'USD',
    total_price: '97.00',
    created_at: '2026-08-19T14:02:00.000Z',
    source_name: 'shop_app',
    financial_status: 'paid',
    fulfillment_status: 'fulfilled',
    email: 'jane@example.com',
    phone: '+1-512-555-0142',
    customer: { id: 55, first_name: 'Jane', last_name: 'Doe' },
    shipping_address: { city: 'Austin', province_code: 'TX', country_code: 'US' },
    line_items: [
      { title: 'Tactical Cap', variant_title: 'Black', sku: 'CAP-BLK', product_id: 7001, variant_id: 9001, vendor: 'Acme', quantity: 2, price: '34.00', total_discount: '5.00' },
      { title: 'Field Notebook', sku: 'NB-A5', product_id: 7003, variant_id: 9004, vendor: 'Field Co', quantity: 1, price: '34.00', total_discount: '0.00' },
    ],
  },
  ...overrides,
});

test('emits one record per line item, sharing the order details', () => {
  const records = ledgerRows(row());
  assert.equal(records.length, 2);
  for (const record of records) {
    assert.equal(record.order_number, '#4000');
    assert.equal(record.reference, 'U59EM');
    assert.equal(record.customer_name, 'Jane Doe');
    assert.equal(record.order_total, '97.00');
  }
});

test('carries product identity: title, variant, sku and ids', () => {
  const [first] = ledgerRows(row());
  assert.equal(first.product, 'Tactical Cap');
  assert.equal(first.variant, 'Black');
  assert.equal(first.sku, 'CAP-BLK');
  assert.equal(first.product_id, 7001);
  assert.equal(first.variant_id, 9001);
  assert.equal(first.vendor, 'Acme');
});

test('line total is quantity x price minus that line discount', () => {
  const [first, second] = ledgerRows(row());
  assert.equal(first.quantity, '2');
  assert.equal(first.unit_price, '34.00');
  assert.equal(first.line_discount, '5.00');
  assert.equal(first.line_total, '63.00', '2 x 34.00 - 5.00');
  assert.equal(second.line_total, '34.00');
});

test('line totals reconcile with the order total', () => {
  const records = ledgerRows(row());
  const sum = records.reduce((total, record) => total + Number(record.line_total), 0);
  assert.equal(sum.toFixed(2), records[0].order_total);
});

test('captures who, where and through which channel', () => {
  const [first] = ledgerRows(row());
  assert.equal(first.customer_email, 'jane@example.com');
  assert.equal(first.customer_phone, '+1-512-555-0142');
  assert.equal(first.customer_id, 55);
  assert.equal(first.ship_city, 'Austin');
  assert.equal(first.ship_province, 'TX');
  assert.equal(first.ship_country, 'US');
  assert.equal(first.channel, 'Shop app');
  assert.equal(first.financial_status, 'paid');
  assert.equal(first.fulfillment_status, 'fulfilled');
});

test('an unfulfilled order says so rather than leaving it blank', () => {
  const [first] = ledgerRows(row({ payload: { ...row().payload, fulfillment_status: null } }));
  assert.equal(first.fulfillment_status, 'unfulfilled');
});

test('redaction removes identity but keeps the commercial record', () => {
  const [first] = ledgerRows(row(), { redact: true });
  assert.equal(first.customer_name, '[redacted]');
  assert.equal(first.customer_email, '[redacted]');
  assert.equal(first.customer_phone, '');
  assert.equal(first.ship_city, '', 'city can identify someone in a small town');
  assert.equal(first.ship_country, 'US', 'country is kept for reporting');
  assert.equal(first.line_total, '63.00', 'money is untouched');
  assert.equal(first.sku, 'CAP-BLK');
});

test('an order with no line items still produces a row', () => {
  const records = ledgerRows(row({ payload: { ...row().payload, line_items: [] } }));
  assert.equal(records.length, 1, 'a complete ledger cannot silently drop an order');
  assert.equal(records[0].order_number, '#4000');
  assert.equal(records[0].product, '');
});

test('survives a sparse payload', () => {
  const records = ledgerRows({ id: 2, order_id: 5, order_name: null, payload: {} });
  assert.equal(records.length, 1);
  assert.equal(records[0].customer_name, '');
  assert.equal(records[0].fulfillment_status, 'unfulfilled');
});

test('every column in the header appears in each record', () => {
  const [first] = ledgerRows(row());
  for (const column of LEDGER_COLUMNS) {
    assert.ok(column in first, `record is missing "${column}"`);
  }
});

test('csv rows line up with the csv header', () => {
  const header = csvHeader().trim().split(',');
  const cells = csvRow(ledgerRows(row())[0]).trim().split(',');
  assert.equal(header.length, LEDGER_COLUMNS.length);
  assert.equal(cells.length, header.length, 'no column drift between header and rows');
});

test('csv escapes a product title containing a comma', () => {
  const payload = { ...row().payload, line_items: [{ title: 'Cap, Black', quantity: 1, price: '10.00', total_discount: '0.00' }] };
  const line = csvRow(ledgerRows(row({ payload }))[0]);
  assert.match(line, /"Cap, Black"/);
});

test('the text block shows the customer and every line item', () => {
  const text = textBlock(row());
  assert.match(text, /#4000/);
  assert.match(text, /U59EM/);
  assert.match(text, /Jane Doe <jane@example\.com>/);
  assert.match(text, /Austin, TX, US/);
  assert.match(text, /Tactical Cap – Black/);
  assert.match(text, /CAP-BLK/);
  assert.match(text, /Field Notebook/);
  assert.match(text, /ORDER TOTAL/);
});

test('the redacted text block hides the customer', () => {
  const text = textBlock(row(), { redact: true });
  assert.doesNotMatch(text, /jane@example\.com/);
  assert.doesNotMatch(text, /Jane Doe/);
  assert.match(text, /Tactical Cap – Black/, 'the purchase itself is still there');
});
