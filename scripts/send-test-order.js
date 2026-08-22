#!/usr/bin/env node
/**
 * Fires a realistic, correctly signed fake order at your running app so you can
 * see the Discord message without waiting for a real sale.
 *
 *   npm run send-test                       # a shipping order (green, full address)
 *   npm run send-test -- --onsite           # an on-site order (pink, no address)
 *   npm run send-test -- https://your-app.example.com
 */
import process from 'node:process';
import { loadDotEnv } from '../src/config.js';
import { signBody } from '../src/shopify.js';

loadDotEnv();

const secret = process.env.SHOPIFY_WEBHOOK_SECRET?.trim();
if (!secret) {
  console.error('✗ SHOPIFY_WEBHOOK_SECRET is not set — it must match the running app.');
  process.exit(1);
}

// The target URL is the first argument that is not a flag — otherwise
// `send-test -- --onsite` treats the flag itself as the address.
const target_ = process.argv.slice(2).find((arg) => !arg.startsWith('--'));
const base = target_ || `http://localhost:${process.env.PORT || 3000}`;
const path = process.env.WEBHOOK_PATH || '/webhooks/shopify';
const target = new URL(path, base).toString();
const topic = process.env.TEST_TOPIC || 'orders/paid';

const onSite = process.argv.includes('--onsite');

// A realistic payload: real Shopify orders carry the recipient's name, street
// lines, postcode and phone, and the message is built from those.
const shippingAddress = {
  first_name: 'Test',
  last_name: 'Customer',
  address1: '2117 Guadalupe St',
  address2: 'Apt 4B',
  city: 'Austin',
  province_code: 'TX',
  province: 'Texas',
  zip: '78705',
  country_code: 'US',
  country: 'United States',
  phone: '+1-512-555-0142',
};

const order = {
  id: 5678901234567,
  name: '#1042',
  order_number: 1042,
  created_at: new Date().toISOString(),
  currency: 'USD',
  total_price: '128.50',
  financial_status: 'paid',
  email: 'test.customer@example.com',
  phone: '+1-512-555-0142',
  note: 'Please leave at the front desk.',
  customer: {
    id: 987654321,
    first_name: 'Test',
    last_name: 'Customer',
    orders_count: 3,
    phone: '+1-512-555-0142',
  },
  discount_codes: [{ code: 'LAUNCH10' }],
  line_items: [
    { quantity: 2, title: 'Tactical Cap', variant_title: 'Black', sku: 'CAP-BLK',
      product_id: 7001, variant_id: 9001, vendor: 'Acme',
      price: '34.00', total_discount: '0.00', requires_shipping: true },
    { quantity: 1, title: 'Field Notebook', variant_title: null, sku: 'NB-A5',
      product_id: 7003, variant_id: 9004, vendor: 'Field Co',
      price: '60.50', total_discount: '0.00', requires_shipping: true },
  ],

  ...(onSite
    ? {
        // Rung up at the counter: the customer walked out with it, so there
        // is no shipping rate and nothing to post.
        source_name: 'pos',
        fulfillment_status: 'fulfilled',
      }
    : {
        source_name: 'shop_app',
        fulfillment_status: null,
        shipping_address: shippingAddress,
        billing_address: shippingAddress,
        shipping_lines: [{ title: 'Standard Shipping', code: 'Standard', price: '0.00' }],
      }),
};

const rawBody = Buffer.from(JSON.stringify(order), 'utf8');

const response = await fetch(target, {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    'x-shopify-topic': topic,
    'x-shopify-shop-domain': process.env.SHOPIFY_STORE_DOMAIN || 'test-store.myshopify.com',
    'x-shopify-webhook-id': `test-${Date.now()}`,
    'x-shopify-hmac-sha256': signBody(rawBody, secret),
  },
  body: rawBody,
});

console.log(`${response.status} ${response.statusText} from ${target}`);
if (!response.ok) {
  console.error(await response.text());
  process.exit(1);
}
console.log(`✓ Sent ${onSite ? 'an ON SITE' : 'a SHIPPING'} order. Check your Discord channel.`);
