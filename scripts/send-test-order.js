#!/usr/bin/env node
/**
 * Fires a realistic, correctly signed fake order at your running app so you can
 * see the Discord message without waiting for a real sale.
 *
 *   npm run send-test                       # posts to http://localhost:3000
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

const base = process.argv[2] || `http://localhost:${process.env.PORT || 3000}`;
const path = process.env.WEBHOOK_PATH || '/webhooks/shopify';
const target = new URL(path, base).toString();
const topic = process.env.TEST_TOPIC || 'orders/paid';

const order = {
  id: 5678901234567,
  name: '#1042',
  order_number: 1042,
  created_at: new Date().toISOString(),
  currency: 'USD',
  total_price: '128.50',
  source_name: 'shop_app',
  email: 'test.customer@example.com',
  note: 'Please leave at the front desk.',
  customer: { first_name: 'Test', last_name: 'Customer', orders_count: 3 },
  shipping_address: { city: 'Austin', province_code: 'TX', country_code: 'US' },
  discount_codes: [{ code: 'LAUNCH10' }],
  line_items: [
    { quantity: 2, title: 'Tactical Cap', variant_title: 'Black', price: '34.00' },
    { quantity: 1, title: 'Field Notebook', variant_title: null, price: '60.50' },
  ],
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
console.log('✓ Sent. Check your Discord channel.');
