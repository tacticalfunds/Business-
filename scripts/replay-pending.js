#!/usr/bin/env node
/**
 * Re-sends Discord notifications for purchases that were recorded but never
 * announced — after a Discord outage, a bad webhook URL, or a crash mid-burst.
 *
 *   npm run replay              # send everything pending
 *   npm run replay -- --dry-run # just show what would be sent
 *
 * The purchases themselves were never at risk; this only catches the
 * notifications up.
 */
import process from 'node:process';
import { loadConfig, loadDotEnv } from '../src/config.js';
import { createPool, createStore } from '../src/store.js';
import { buildDiscordMessage } from '../src/format.js';
import { sendToDiscord } from '../src/discord.js';

loadDotEnv();

const dryRun = process.argv.includes('--dry-run');
const limit = Number(process.argv.find((a) => /^\d+$/.test(a)) || 100);

let config;
try {
  config = loadConfig();
} catch (error) {
  console.error(`✗ ${error.message}`);
  process.exit(1);
}

const pool = createPool(config);
const store = createStore(pool);

const pending = await store.unnotified(limit);

if (!pending.length) {
  console.log('Nothing pending — every recorded purchase has been announced.');
  await store.close();
  process.exit(0);
}

console.log(`${pending.length} purchase(s) recorded but not announced.\n`);

let sent = 0;
for (const row of pending) {
  const order = row.payload;
  const label = `${row.topic} ${order.name || order.id || row.id}`;

  if (dryRun) {
    console.log(`  would send: ${label}`);
    continue;
  }

  const message = buildDiscordMessage(order, {
    topic: row.topic,
    shopDomain: row.shop_domain || config.shopDomain,
    showCustomer: config.showCustomer,
    maxLineItems: config.maxLineItems,
    // Never re-ping a role for something that already happened.
    mentionRoleId: '',
  });

  const ok = await sendToDiscord(config.discordWebhookUrl, message);
  if (ok) {
    await store.markNotified(row.id);
    sent += 1;
    console.log(`  ✓ ${label}`);
  } else {
    console.error(`  ✗ ${label} — leaving it pending, run again later`);
    break; // Discord is unhappy; stop rather than burn through the backlog.
  }

  // Stay comfortably inside Discord's per-channel webhook rate limit.
  await new Promise((resolve) => setTimeout(resolve, 250));
}

if (!dryRun) console.log(`\nSent ${sent} of ${pending.length}.`);
await store.close();
