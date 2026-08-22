import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyFulfillment, fulfillmentBadge, PICKUP, SHIPPING, DIGITAL } from '../src/fulfillment.js';

const type = (order) => classifyFulfillment(order).type;

test('a point-of-sale order was carried out of the shop', () => {
  assert.equal(type({ source_name: 'pos', line_items: [{ requires_shipping: true }] }), PICKUP);
});

test('an explicit pickup delivery method wins over everything else', () => {
  // Shopify can attach a shipping address to a local-pickup order; the
  // declared method is the authority, not the presence of an address.
  const order = {
    fulfillment_orders: [{ delivery_method: { method_type: 'PICK_UP' } }],
    shipping_address: { address1: '1 Main St', city: 'Austin', zip: '78701' },
    shipping_lines: [{ title: 'Standard' }],
  };
  assert.equal(type(order), PICKUP);
});

test('a retail delivery method is a pickup', () => {
  assert.equal(type({ fulfillment_orders: [{ delivery_method: { method_type: 'RETAIL' } }] }), PICKUP);
});

test('local delivery still has to be taken to them', () => {
  assert.equal(type({ fulfillment_orders: [{ delivery_method: { method_type: 'LOCAL' } }] }), SHIPPING);
});

test('a shipping line named like a pickup is a pickup', () => {
  for (const title of ['Pickup', 'Local pickup', 'Collect in store', 'Will call', 'In-store collection']) {
    assert.equal(type({ shipping_lines: [{ title }], shipping_address: { city: 'Austin' } }), PICKUP, title);
  }
});

test('an ordinary delivery with an address and a rate needs shipping', () => {
  const order = {
    shipping_address: { address1: '1 Main St', city: 'Austin', zip: '78701' },
    shipping_lines: [{ title: 'Standard' }],
    line_items: [{ requires_shipping: true }],
  };
  assert.equal(type(order), SHIPPING);
});

test('an order where nothing requires shipping has nothing to send', () => {
  assert.equal(type({ line_items: [{ requires_shipping: false }, { requires_shipping: false }] }), DIGITAL);
});

test('one physical item among digital ones still needs shipping', () => {
  const order = {
    line_items: [{ requires_shipping: false }, { requires_shipping: true }],
    shipping_address: { address1: '2 Oak Rd', zip: '90210' },
  };
  assert.equal(type(order), SHIPPING);
});

test('an empty shipping address is not an address', () => {
  // Shopify sometimes includes the object with only a name in it.
  const order = {
    shipping_address: { first_name: 'Jane', last_name: 'Doe' },
    line_items: [{ requires_shipping: true }],
  };
  assert.equal(type(order), SHIPPING, 'falls through to the safe default');
  assert.match(classifyFulfillment(order).reason, /assuming shipping/);
});

test('an unknown order defaults to shipping, never to pickup', () => {
  // Calling a shipment a pickup means nobody posts it and the customer gets
  // nothing. The reverse is noticed as soon as someone looks for an address.
  assert.equal(type({}), SHIPPING);
  assert.equal(type({ line_items: [] }), SHIPPING);
  assert.equal(type({ line_items: [{ quantity: 1 }] }), SHIPPING);
  assert.equal(classifyFulfillment(undefined).type, SHIPPING);
});

test('every classification explains itself', () => {
  for (const order of [{ source_name: 'pos' }, { shipping_address: { zip: '1' } }, {}]) {
    const result = classifyFulfillment(order);
    assert.ok(result.reason.length > 0, 'has a reason');
    assert.ok(result.label.length > 0, 'has a label');
  }
});

test('badges are distinct per type', () => {
  const badges = [PICKUP, SHIPPING, DIGITAL].map(fulfillmentBadge);
  assert.equal(new Set(badges).size, 3);
  assert.match(fulfillmentBadge(PICKUP), /ON SITE/);
  assert.match(fulfillmentBadge(SHIPPING), /SHIPPING/);
});
