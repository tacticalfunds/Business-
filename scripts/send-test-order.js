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
import { buildSampleOrder } from '../src/sample-order.js';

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

const order = buildSampleOrder({ onSite, id: 5678901234567, name: '#1042' });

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
