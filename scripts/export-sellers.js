#!/usr/bin/env node
/**
 * Exports everything sold, from the purchase log.
 *
 *   npm run export                              # all products, CSV to stdout
 *   npm run export -- --by vendor               # group by vendor instead
 *   npm run export -- --since 2026-01-01        # from a date
 *   npm run export -- --since 2026-01-01 --until 2026-04-01
 *   npm run export -- --days 30                 # rolling window
 *   npm run export -- --out sellers.csv         # write a file
 *   npm run export -- --format json             # JSON instead of CSV
 *   npm run export -- --bom                     # UTF-8 BOM, for Excel
 *
 * Orders logged under both orders/create and orders/paid are counted once.
 */
import process from 'node:process';
import { writeFileSync } from 'node:fs';
import { loadConfig, loadDotEnv } from '../src/config.js';
import { createPool, createStore } from '../src/store.js';
import { toCsv } from '../src/csv.js';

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

const groupBy = arg('by', 'product');
if (!['product', 'vendor'].includes(groupBy)) {
  console.error(`✗ --by must be "product" or "vendor", got "${groupBy}"`);
  process.exit(1);
}

const format = arg('format', 'csv');
if (!['csv', 'json'].includes(format)) {
  console.error(`✗ --format must be "csv" or "json", got "${format}"`);
  process.exit(1);
}

const days = arg('days');
let since = parseDate(arg('since'), '--since');
if (days) {
  if (!/^\d+$/.test(days)) {
    console.error(`✗ --days must be a whole number of days, got "${days}"`);
    process.exit(1);
  }
  since = new Date(Date.now() - Number(days) * 86_400_000).toISOString();
}
// No window given means everything ever recorded.
since ||= new Date(0).toISOString();
const until = parseDate(arg('until'), '--until');

let config;
try {
  config = loadConfig();
} catch (error) {
  console.error(`✗ ${error.message}`);
  process.exit(1);
}

const pool = createPool(config);
const store = createStore(pool);

let rows;
try {
  rows = await store.productSales({ since, until, groupBy });
} catch (error) {
  console.error(`✗ could not read the purchase log: ${error.message}`);
  await store.close().catch(() => {});
  process.exit(1);
}
await store.close();

const columns =
  groupBy === 'vendor'
    ? ['name', 'units', 'gross', 'discounts', 'net', 'orders', 'currency', 'first_sold', 'last_sold']
    : ['name', 'vendor', 'sku', 'units', 'gross', 'discounts', 'net', 'orders', 'currency', 'first_sold', 'last_sold'];

const HEADERS = {
  name: groupBy === 'vendor' ? 'vendor' : 'product',
  first_sold: 'first_sold_at',
  last_sold: 'last_sold_at',
};

const shaped = rows.map((row) => {
  const out = {};
  for (const column of columns) {
    const key = HEADERS[column] || column;
    const value = row[column];
    out[key] = value instanceof Date ? value.toISOString() : value;
  }
  return out;
});

const output =
  format === 'json'
    ? `${JSON.stringify(shaped, null, 2)}\n`
    : (flag('bom') ? '﻿' : '') + toCsv(shaped, columns.map((c) => HEADERS[c] || c));

const outPath = arg('out');
if (outPath) {
  writeFileSync(outPath, output, 'utf8');
  const totalUnits = rows.reduce((sum, row) => sum + Number(row.units || 0), 0);
  console.error(`✓ ${rows.length} ${groupBy}(s), ${totalUnits} units → ${outPath}`);
} else {
  process.stdout.write(output);
}
