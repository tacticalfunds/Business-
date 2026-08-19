#!/usr/bin/env node
/**
 * Registers (or lists) Shopify webhook subscriptions that point at this app.
 *
 *   npm run register-webhooks            # create the subscriptions
 *   npm run list-webhooks                # show what is registered today
 *
 * Requires in .env:
 *   SHOPIFY_STORE_DOMAIN=my-store.myshopify.com
 *   SHOPIFY_ADMIN_TOKEN=shpat_...        (custom app admin token, scope: write_orders)
 *   PUBLIC_URL=https://your-app.example.com
 */
import process from 'node:process';
import { loadDotEnv } from '../src/config.js';

loadDotEnv();

const storeDomain = process.env.SHOPIFY_STORE_DOMAIN?.trim();
const adminToken = process.env.SHOPIFY_ADMIN_TOKEN?.trim();
const publicUrl = process.env.PUBLIC_URL?.trim();
const webhookPath = process.env.WEBHOOK_PATH || '/webhooks/shopify';
// Bump this if Shopify reports the version as unsupported; any recent stable
// version works, the webhook mutations have been stable for years.
const apiVersion = process.env.SHOPIFY_API_VERSION || '2026-01';

const listOnly = process.argv.includes('--list');

const topics = (process.env.SHOPIFY_TOPICS || 'orders/paid')
  .split(',')
  .map((t) => t.trim())
  .filter(Boolean);

function fail(message) {
  console.error(`✗ ${message}`);
  process.exit(1);
}

if (!storeDomain) fail('SHOPIFY_STORE_DOMAIN is not set.');
if (!adminToken) fail('SHOPIFY_ADMIN_TOKEN is not set.');
if (!listOnly && !publicUrl) fail('PUBLIC_URL is not set (the https URL Shopify should call).');
if (publicUrl && !publicUrl.startsWith('https://')) {
  fail('PUBLIC_URL must start with https:// — Shopify will not deliver to plain http.');
}

const endpoint = `https://${storeDomain}/admin/api/${apiVersion}/graphql.json`;

async function graphql(query, variables) {
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'X-Shopify-Access-Token': adminToken,
    },
    body: JSON.stringify({ query, variables }),
  });

  const text = await response.text();
  if (!response.ok) {
    fail(`Shopify Admin API returned ${response.status}: ${text.slice(0, 500)}`);
  }

  const body = JSON.parse(text);
  if (body.errors?.length) {
    fail(`GraphQL error: ${body.errors.map((e) => e.message).join('; ')}`);
  }
  return body.data;
}

const LIST_QUERY = `
  query {
    webhookSubscriptions(first: 100) {
      edges {
        node {
          id
          topic
          endpoint { __typename ... on WebhookHttpEndpoint { callbackUrl } }
        }
      }
    }
  }
`;

const CREATE_MUTATION = `
  mutation ($topic: WebhookSubscriptionTopic!, $subscription: WebhookSubscriptionInput!) {
    webhookSubscriptionCreate(topic: $topic, webhookSubscription: $subscription) {
      webhookSubscription { id topic }
      userErrors { field message }
    }
  }
`;

async function listSubscriptions() {
  const data = await graphql(LIST_QUERY);
  return data.webhookSubscriptions.edges.map((edge) => ({
    id: edge.node.id,
    topic: edge.node.topic,
    callbackUrl: edge.node.endpoint?.callbackUrl || '(non-http endpoint)',
  }));
}

const existing = await listSubscriptions();

if (listOnly) {
  if (!existing.length) console.log('No webhook subscriptions registered.');
  for (const sub of existing) console.log(`${sub.topic.padEnd(20)} → ${sub.callbackUrl}`);
  process.exit(0);
}

const callbackUrl = new URL(webhookPath, publicUrl).toString();
console.log(`Registering webhooks on ${storeDomain} → ${callbackUrl}\n`);

for (const topic of topics) {
  const enumTopic = topic.replace(/[/-]/g, '_').toUpperCase();
  const already = existing.find(
    (sub) => sub.topic === enumTopic && sub.callbackUrl === callbackUrl
  );
  if (already) {
    console.log(`= ${topic} already registered, skipping`);
    continue;
  }

  const data = await graphql(CREATE_MUTATION, {
    topic: enumTopic,
    subscription: { callbackUrl, format: 'JSON' },
  });

  const errors = data.webhookSubscriptionCreate.userErrors;
  if (errors?.length) {
    console.error(`✗ ${topic}: ${errors.map((e) => e.message).join('; ')}`);
    continue;
  }
  console.log(`✓ ${topic} registered`);
}

console.log('\nDone. Run `npm run list-webhooks` to confirm.');
