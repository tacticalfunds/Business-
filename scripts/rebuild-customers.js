#!/usr/bin/env node
/**
 * Rebuilds customer profiles from the purchase log.
 *
 *   npm run rebuild-customers
 *
 * Profiles are derived data, so this is always safe to run: it re-reads every
 * recorded order and re-upserts the profile. Use it after enabling profiles on
 * an existing log, or if you ever suspect the table has drifted.
 */
import process from 'node:process';
import { loadConfig, loadDotEnv } from '../src/config.js';
import { createPool, createStore } from '../src/store.js';

loadDotEnv();

let config;
try {
  config = loadConfig();
} catch (error) {
  console.error(`✗ ${error.message}`);
  process.exit(1);
}

const pool = createPool(config);
const store = createStore(pool);
await store.migrate();

const BATCH = 500;
let offset = 0;
let seen = 0;
let profiles = 0;

for (;;) {
  const { rows } = await pool.query(
    `SELECT shop_domain, payload FROM purchase_log
      WHERE topic LIKE 'orders/%'
      ORDER BY id ASC LIMIT $1 OFFSET $2`,
    [BATCH, offset]
  );
  if (!rows.length) break;

  for (const row of rows) {
    seen += 1;
    const result = await store.upsertCustomer({ shopDomain: row.shop_domain, order: row.payload });
    if (result) profiles += 1;
  }

  offset += rows.length;
  process.stderr.write(`\r  ${seen} orders scanned…`);
}

process.stderr.write('\r');
console.log(`✓ Scanned ${seen} orders, ${profiles} carried customer details.`);
console.log(`  ${await store.customerCount()} profiles on file.`);
await store.close();
