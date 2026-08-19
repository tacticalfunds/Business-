#!/usr/bin/env node
/**
 * Writes the complete transaction ledger: every order, every line item, who
 * bought it, where it shipped, what it was, its SKU and product id, and what
 * it cost.
 *
 *   npm run ledger                              # readable .txt to stdout
 *   npm run ledger -- --out ledger.txt
 *   npm run ledger -- --format csv --out ledger.csv
 *   npm run ledger -- --format jsonl --out ledger.jsonl
 *   npm run ledger -- --days 30 --out last-month.txt
 *   npm run ledger -- --since 2026-01-01 --until 2026-04-01
 *   npm run ledger -- --redact --out ledger-anon.csv
 *
 * THIS FILE CONTAINS PERSONAL DATA: every customer's name, email, phone and
 * shipping address in one place. Treat it like a password dump — do not commit
 * it, do not email it around, delete it when you are done. --redact drops the
 * identifying fields and keeps the commercial ones.
 *
 * Rows are streamed in pages, so the log can be far larger than memory.
 */
import process from 'node:process';
import { createWriteStream } from 'node:fs';
import { once } from 'node:events';
import { loadConfig, loadDotEnv } from '../src/config.js';
import { createPool, createStore } from '../src/store.js';
import {
  ledgerRows,
  csvHeader,
  csvRow,
  textHeader,
  textBlock,
  textFooter,
  LEDGER_COLUMNS,
} from '../src/ledger.js';

loadDotEnv();

function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) return fallback;
  const value = process.argv[index + 1];
  if (!value || value.startsWith('--')) {
    console.error(`✗ --${name} needs a value`);
    process.exit(1);
  }
  return value;
}
const flag = (name) => process.argv.includes(`--${name}`);

function parseDate(value, label) {
  if (!value) return null;
  const date = new Date(/^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00Z` : value);
  if (Number.isNaN(date.getTime())) {
    console.error(`✗ ${label} is not a date I can read: "${value}"`);
    process.exit(1);
  }
  return date.toISOString();
}

const format = arg('format', 'txt');
if (!['txt', 'csv', 'jsonl'].includes(format)) {
  console.error(`✗ --format must be txt, csv or jsonl, got "${format}"`);
  process.exit(1);
}

const days = arg('days');
let since = parseDate(arg('since'), '--since');
if (days) {
  if (!/^\d+$/.test(days)) {
    console.error(`✗ --days must be a whole number, got "${days}"`);
    process.exit(1);
  }
  since = new Date(Date.now() - Number(days) * 86_400_000).toISOString();
}
const until = parseDate(arg('until'), '--until');
const redact = flag('redact');
const outPath = arg('out');

let config;
try {
  config = loadConfig();
} catch (error) {
  console.error(`✗ ${error.message}`);
  process.exit(1);
}

const store = createStore(createPool(config));

const out = outPath ? createWriteStream(outPath, { encoding: 'utf8' }) : process.stdout;
/** Respects backpressure so a huge ledger cannot balloon in memory. */
async function write(text) {
  if (!out.write(text)) await once(out, 'drain');
}

const windowLabel = days
  ? `last ${days} days`
  : since || until
    ? `${(since || 'the beginning').slice(0, 10)} to ${(until || 'now').slice(0, 10)}`
    : 'all time';

if (format === 'txt') {
  await write(textHeader({
    shop: config.shopDomain,
    window: windowLabel,
    generatedAt: new Date().toISOString(),
  }));
} else if (format === 'csv') {
  await write(csvHeader());
}

let afterId = 0;
let orders = 0;
let items = 0;
let revenue = 0;
let currency = 'USD';

for (;;) {
  const page = await store.ordersAfter({ afterId, limit: 500, since, until });
  if (!page.length) break;

  for (const row of page) {
    afterId = Number(row.id);
    orders += 1;

    const total = Number(row.total_price);
    if (Number.isFinite(total)) revenue += total;
    if (row.currency) currency = row.currency;

    if (format === 'txt') {
      await write(textBlock(row, { redact }));
      items += (row.payload?.line_items?.length ?? 1);
    } else {
      const records = ledgerRows(row, { redact });
      items += records.length;
      for (const record of records) {
        await write(format === 'csv' ? csvRow(record) : `${JSON.stringify(record)}\n`);
      }
    }
  }

  if (outPath) process.stderr.write(`\r  ${orders} orders, ${items} line items…`);
}

if (format === 'txt') {
  await write(textFooter({ orders, items, revenue, currency }));
}

if (outPath) {
  out.end();
  await once(out, 'finish');
  process.stderr.write('\r');
  console.error(`✓ ${orders} orders, ${items} line items → ${outPath}`);
  if (!redact) {
    console.error('  ⚠ Contains customer names, emails, phones and addresses.');
    console.error('    Do not commit it. Use --redact for a shareable copy.');
  }
} else if (orders === 0 && format !== 'txt') {
  console.error('(no orders in the window)');
}

await store.close();
