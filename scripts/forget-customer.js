#!/usr/bin/env node
/**
 * Erases a customer: deletes their profile and scrubs their personal details
 * from every stored payload.
 *
 *   npm run forget-customer -- jane@example.com
 *   npm run forget-customer -- jane@example.com --dry-run
 *
 * For a deletion request, or Shopify's customers/redact webhook. Order rows
 * themselves are kept — the sale still happened and the revenue figures stay
 * correct — but the person behind them is removed.
 */
import process from 'node:process';
import { loadConfig, loadDotEnv } from '../src/config.js';
import { createPool, createStore } from '../src/store.js';

loadDotEnv();

const query = process.argv.slice(2).find((a) => !a.startsWith('--'));
const dryRun = process.argv.includes('--dry-run');

if (!query) {
  console.error('✗ Give an email address or Shopify customer id.');
  console.error('  npm run forget-customer -- jane@example.com');
  process.exit(1);
}

let config;
try {
  config = loadConfig();
} catch (error) {
  console.error(`✗ ${error.message}`);
  process.exit(1);
}

const store = createStore(createPool(config));
const found = await store.findCustomer(query);

if (!found) {
  console.log(`No customer matching "${query}".`);
  await store.close();
  process.exit(0);
}

const name = [found.first_name, found.last_name].filter(Boolean).join(' ') || '(no name)';
console.log(`Found: ${name} <${found.email || 'no email'}> — ${found.stats.orders} order(s).`);

if (dryRun) {
  console.log('Dry run: nothing changed.');
  await store.close();
  process.exit(0);
}

const result = await store.forgetCustomer(query);
console.log(`✓ Removed ${result.removed} profile, scrubbed ${result.scrubbed} order payload(s).`);
console.log('  Order rows and revenue totals are unchanged.');
await store.close();
