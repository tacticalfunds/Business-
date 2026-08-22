import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildDiscordMessage, formatMoney, truncate } from '../src/format.js';

const order = {
  id: 123,
  name: '#1001',
  currency: 'USD',
  total_price: '128.50',
  source_name: 'shop_app',
  email: 'jane@example.com',
  created_at: '2026-08-19T12:00:00Z',
  customer: { first_name: 'Jane', last_name: 'Doe', orders_count: 3 },
  shipping_address: { city: 'Austin', province_code: 'TX', country_code: 'US' },
  line_items: [
    { quantity: 2, title: 'Cap', variant_title: 'Black', price: '34.00' },
    { quantity: 1, title: 'Notebook', price: '60.50' },
  ],
};

const field = (message, name) => message.embeds[0].fields.find((f) => f.name === name);

test('builds an embed with totals, item count and channel', () => {
  const message = buildDiscordMessage(order, { topic: 'orders/paid', shopDomain: 'demo.myshopify.com' });
  const embed = message.embeds[0];

  assert.equal(embed.title, '📦 SHIPPING · Order paid #1001',
    'the badge leads the title — it is the first thing read');
  assert.equal(field(message, 'Total').value, '$128.50');
  assert.equal(field(message, 'Items').value, '3');
  assert.equal(field(message, 'Channel').value, 'Shop app');
  assert.equal(embed.url, 'https://admin.shopify.com/store/demo/orders/123');
  assert.equal(embed.footer.text, 'demo.myshopify.com');
});

test('lists line items with quantity, variant and price', () => {
  const message = buildDiscordMessage(order, { topic: 'orders/create' });
  assert.equal(field(message, 'Products').value, '• 2 × Cap – Black — $34.00\n• 1 × Notebook — $60.50');
});

test('omits customer details when showCustomer is false', () => {
  const message = buildDiscordMessage(order, { showCustomer: false });
  assert.equal(field(message, 'Customer'), undefined);
  assert.equal(field(message, 'Ships to'), undefined);
  assert.ok(field(message, 'Total'), 'order total is still reported');
});

test('caps the product list and says how many were hidden', () => {
  const many = {
    ...order,
    line_items: Array.from({ length: 15 }, (_, i) => ({ quantity: 1, title: `Item ${i}`, price: '1.00' })),
  };
  const value = field(buildDiscordMessage(many, { maxLineItems: 3 }), 'Products').value;
  assert.equal(value.split('\n').length, 4);
  assert.match(value, /and 12 more item\(s\)/);
});

test('stays inside Discord field limits for very long product lists', () => {
  const huge = {
    ...order,
    line_items: Array.from({ length: 50 }, (_, i) => ({ quantity: 1, title: 'X'.repeat(100) + i, price: '1.00' })),
  };
  const value = field(buildDiscordMessage(huge, { maxLineItems: 50 }), 'Products').value;
  assert.ok(value.length <= 1024, `expected <=1024 chars, got ${value.length}`);
});

test('never allows @everyone, and pings only the configured role', () => {
  const plain = buildDiscordMessage(order, {});
  assert.deepEqual(plain.allowed_mentions, { parse: [] });

  const pinged = buildDiscordMessage(order, { mentionRoleId: '999' });
  assert.equal(pinged.content, '<@&999>');
  assert.deepEqual(pinged.allowed_mentions, { parse: [], roles: ['999'] });
});

test('survives a sparse payload without throwing', () => {
  const message = buildDiscordMessage({ id: 7 }, { topic: 'orders/create' });
  assert.equal(message.embeds[0].title, '📦 SHIPPING · New order #7');
  assert.ok(Array.isArray(message.embeds[0].fields));
});

test('uses a distinct colour and wording per topic', () => {
  const paid = buildDiscordMessage(order, { topic: 'orders/paid' }).embeds[0];
  const cancelled = buildDiscordMessage(order, { topic: 'orders/cancelled' }).embeds[0];
  assert.notEqual(paid.color, cancelled.color);
  assert.match(cancelled.title, /Order cancelled/);
});

test('money and truncation helpers', () => {
  assert.equal(formatMoney('9.5', 'USD'), '$9.50');
  assert.equal(formatMoney('not-a-number', 'USD'), null);
  assert.equal(formatMoney('9.5', null), '9.50');
  assert.equal(truncate('abcdef', 4), 'abc…');
  assert.equal(truncate('abc', 10), 'abc');
});

test('the title and fields distinguish a pickup from a shipment', () => {
  const base = { id: 1, name: '#1', total_price: '10.00', currency: 'USD',
    line_items: [{ quantity: 1, title: 'Cap', price: '10.00', requires_shipping: true }] };

  const shipped = buildDiscordMessage({
    ...base,
    shipping_address: { address1: '1 Main St', city: 'Austin', province_code: 'TX', country_code: 'US', zip: '78701' },
    shipping_lines: [{ title: 'Standard' }],
  }, { topic: 'orders/paid' });

  const collected = buildDiscordMessage({ ...base, source_name: 'pos' }, { topic: 'orders/paid' });

  assert.match(shipped.embeds[0].title, /^📦 SHIPPING · /);
  assert.match(collected.embeds[0].title, /^🏪 ON SITE · /);

  const fieldOf = (m, n) => m.embeds[0].fields.find((f) => f.name === n);

  // An address is meaningless on an order nobody is posting.
  assert.ok(fieldOf(shipped, 'Ship to'), 'a shipment says where it goes');
  assert.equal(fieldOf(collected, 'Ship to'), undefined);
});

test('an on-site order is pink and carries no address', () => {
  const message = buildDiscordMessage({
    id: 1, name: '#1', total_price: '45.00', currency: 'USD', source_name: 'pos',
    // Shopify may still attach an address; an on-site order must not show it.
    shipping_address: { first_name: 'Walk', last_name: 'In', address1: '1 Main St', city: 'Austin', zip: '78701' },
    line_items: [{ quantity: 1, title: 'Belt', price: '45.00', requires_shipping: true }],
  }, { topic: 'orders/paid' });

  assert.equal(message.embeds[0].color, 0xeb459e, 'pink');
  assert.equal(message.embeds[0].fields.find((f) => f.name === 'Ship to'), undefined);
  assert.equal(message.embeds[0].fields.find((f) => f.name === 'Ships to'), undefined);
});

test('a shipping order is green and carries the full address', () => {
  const message = buildDiscordMessage({
    id: 2, name: '#2', total_price: '45.00', currency: 'USD',
    shipping_lines: [{ title: 'Standard' }],
    shipping_address: {
      first_name: 'Ship', last_name: 'It', address1: '9 Elm St', address2: 'Apt 4',
      city: 'Portland', province_code: 'OR', zip: '97201', country_code: 'US',
    },
    line_items: [{ quantity: 1, title: 'Belt', price: '45.00', requires_shipping: true }],
  }, { topic: 'orders/paid' });

  assert.equal(message.embeds[0].color, 0x57f287, 'green');
  const shipTo = message.embeds[0].fields.find((f) => f.name === 'Ship to');
  assert.equal(shipTo.value, 'Ship It\n9 Elm St\nApt 4\nPortland, OR 97201\nUS');
});

test('a shipment with no address says so instead of looking complete', () => {
  const message = buildDiscordMessage({
    id: 3, name: '#3', total_price: '45.00', currency: 'USD',
    shipping_lines: [{ title: 'Standard' }],
    line_items: [{ quantity: 1, title: 'Belt', price: '45.00', requires_shipping: true }],
  }, { topic: 'orders/paid' });

  const shipTo = message.embeds[0].fields.find((f) => f.name === 'Ship to');
  assert.match(shipTo.value, /No address on this order/);
});

test('a cancellation keeps its alert colour over the fulfillment colour', () => {
  const message = buildDiscordMessage(
    { id: 4, name: '#4', total_price: '45.00', currency: 'USD', source_name: 'pos' },
    { topic: 'orders/cancelled' }
  );
  assert.equal(message.embeds[0].color, 0xd72c0d, 'red — the problem outranks the handover type');
});

test('hiding customer details also hides the shipping address', () => {
  const message = buildDiscordMessage({
    id: 5, name: '#5', total_price: '45.00', currency: 'USD',
    shipping_lines: [{ title: 'Standard' }],
    shipping_address: { address1: '9 Elm St', city: 'Portland', zip: '97201' },
    line_items: [{ quantity: 1, title: 'Belt', price: '45.00', requires_shipping: true }],
  }, { topic: 'orders/paid', showCustomer: false });

  assert.equal(message.embeds[0].fields.find((f) => f.name === 'Ship to'), undefined);
  assert.equal(message.embeds[0].color, 0x57f287, 'still green');
});

test('the very first thing in the title is on-site or shipping', () => {
  const items = [{ quantity: 1, title: 'Belt', price: '45.00', requires_shipping: true }];

  const onSite = buildDiscordMessage(
    { id: 1, name: '#1', total_price: '45.00', currency: 'USD', source_name: 'pos', line_items: items },
    { topic: 'orders/paid' }
  );
  const shipping = buildDiscordMessage(
    { id: 2, name: '#2', total_price: '45.00', currency: 'USD',
      shipping_lines: [{ title: 'Standard' }],
      shipping_address: { address1: '9 Elm St', city: 'Portland', zip: '97201' },
      line_items: items },
    { topic: 'orders/paid' }
  );

  assert.equal(onSite.embeds[0].title, '🏪 ON SITE · Order paid #1');
  assert.equal(shipping.embeds[0].title, '📦 SHIPPING · Order paid #2');

  // Even on an exception topic, the handover type still leads.
  const cancelled = buildDiscordMessage(
    { id: 3, name: '#3', total_price: '45.00', currency: 'USD', source_name: 'pos', line_items: items },
    { topic: 'orders/cancelled' }
  );
  assert.match(cancelled.embeds[0].title, /^🏪 ON SITE · Order cancelled/);
});

test('the redundant Fulfillment field is gone — title, colour and address say it', () => {
  const message = buildDiscordMessage(
    { id: 1, name: '#1', total_price: '45.00', currency: 'USD', source_name: 'pos',
      line_items: [{ quantity: 1, title: 'Belt', price: '45.00' }] },
    { topic: 'orders/paid' }
  );
  assert.equal(message.embeds[0].fields.find((f) => f.name === 'Fulfillment'), undefined);
  assert.match(message.embeds[0].title, /ON SITE/);
});

test('the customer block is name, phone then email, one per line', () => {
  const message = buildDiscordMessage({
    id: 1, name: '#1', total_price: '10.00', currency: 'USD',
    email: 'johndoe@gmail.com',
    phone: '123-426-2906',
    customer: { first_name: 'John', last_name: 'Doe', phone: '123-426-2906', orders_count: 3 },
  }, { topic: 'orders/paid' });

  const customer = message.embeds[0].fields.find((f) => f.name === 'Customer');
  assert.equal(customer.value, 'John Doe\n123-426-2906\njohndoe@gmail.com');
  assert.equal(customer.inline, false, 'needs full width to stack');
});

test('a missing detail is dropped, not left as a blank line', () => {
  const noPhone = buildDiscordMessage({
    id: 2, name: '#2', total_price: '10.00', currency: 'USD',
    email: 'jane@example.com',
    customer: { first_name: 'Jane', last_name: 'Roe' },
  }, { topic: 'orders/paid' });

  const value = noPhone.embeds[0].fields.find((f) => f.name === 'Customer').value;
  assert.equal(value, 'Jane Roe\njane@example.com');
  assert.doesNotMatch(value, /\n\n/, 'no empty lines');
});

test('the phone is found on the address when the customer record lacks one', () => {
  const message = buildDiscordMessage({
    id: 3, name: '#3', total_price: '10.00', currency: 'USD',
    email: 'jane@example.com',
    customer: { first_name: 'Jane', last_name: 'Roe' },
    shipping_address: { phone: '+1-512-555-0142' },
  }, { topic: 'orders/paid' });

  assert.equal(
    message.embeds[0].fields.find((f) => f.name === 'Customer').value,
    'Jane Roe\n+1-512-555-0142\njane@example.com'
  );
});

test('a guest checkout with only an email still gets a customer block', () => {
  const message = buildDiscordMessage(
    { id: 4, name: '#4', total_price: '10.00', currency: 'USD', email: 'guest@example.com' },
    { topic: 'orders/paid' }
  );
  assert.equal(message.embeds[0].fields.find((f) => f.name === 'Customer').value, 'guest@example.com');
});

test('no customer field at all when nothing is known', () => {
  const message = buildDiscordMessage(
    { id: 5, name: '#5', total_price: '10.00', currency: 'USD' },
    { topic: 'orders/paid' }
  );
  assert.equal(message.embeds[0].fields.find((f) => f.name === 'Customer'), undefined);
});

test('the name falls back to the shipping address', () => {
  const message = buildDiscordMessage({
    id: 6, name: '#6', total_price: '10.00', currency: 'USD',
    email: 'someone@example.com',
    shipping_address: { first_name: 'Ship', last_name: 'Recipient' },
  }, { topic: 'orders/paid' });

  assert.match(
    message.embeds[0].fields.find((f) => f.name === 'Customer').value,
    /^Ship Recipient\n/
  );
});
