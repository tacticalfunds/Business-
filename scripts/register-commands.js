#!/usr/bin/env node
/**
 * Registers the slash commands with Discord.
 *
 *   npm run register-commands                  # global (up to 1h to appear)
 *   npm run register-commands -- --guild <id>   # one server, appears instantly
 *   npm run register-commands -- --list
 *   npm run register-commands -- --clear
 *
 * Requires DISCORD_APPLICATION_ID and DISCORD_BOT_TOKEN.
 */
import process from 'node:process';
import { loadDotEnv } from '../src/config.js';

loadDotEnv();

const applicationId = process.env.DISCORD_APPLICATION_ID?.trim();
const botToken = process.env.DISCORD_BOT_TOKEN?.trim();

function fail(message) {
  console.error(`✗ ${message}`);
  process.exit(1);
}

if (!applicationId) fail('DISCORD_APPLICATION_ID is not set (Discord Developer Portal → your app → Application ID).');
if (!botToken) fail('DISCORD_BOT_TOKEN is not set (Developer Portal → Bot → Reset Token).');

const arg = (name) => {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? null : process.argv[index + 1];
};
const guildId = arg('guild');
const listOnly = process.argv.includes('--list');
const clear = process.argv.includes('--clear');

const OPTION = { STRING: 3, INTEGER: 4 };

const COMMANDS = [
  {
    name: 'daily_summary',
    description: 'Orders, revenue and best sellers so far today',
  },
  {
    name: 'search_order',
    description: 'Look up an order from the purchase log',
    options: [
      {
        name: 'order_number',
        description: 'Order number (1042), reference code (A36CF), or Shopify id',
        type: OPTION.STRING,
        required: true,
      },
    ],
  },
  {
    name: 'export',
    description: 'Export everything sold as a CSV',
    options: [
      {
        name: 'group_by',
        description: 'Group rows by product or by vendor (default: product)',
        type: OPTION.STRING,
        required: false,
        choices: [
          { name: 'product', value: 'product' },
          { name: 'vendor', value: 'vendor' },
        ],
      },
      {
        name: 'days',
        description: 'Only include the last N days (default: all time)',
        type: OPTION.INTEGER,
        required: false,
        min_value: 1,
        max_value: 3650,
      },
    ],
  },
  {
    name: 'view_queue',
    description: 'Delivery backlog and any purchases not yet announced',
  },
  {
    name: 'escalate_order',
    description: 'Flag an order for follow-up and alert the team',
    options: [
      {
        name: 'order_number',
        description: 'Order number (1042), reference code (A36CF), or Shopify id',
        type: OPTION.STRING,
        required: true,
      },
      {
        name: 'reason',
        description: 'Why it needs attention',
        type: OPTION.STRING,
        required: false,
      },
    ],
  },
  {
    name: 'resolve_order',
    description: 'Clear an escalation on an order',
    options: [
      {
        name: 'order_number',
        description: 'Order number (1042), reference code (A36CF), or Shopify id',
        type: OPTION.STRING,
        required: true,
      },
      { name: 'note', description: 'What was done about it', type: OPTION.STRING, required: false },
    ],
  },
  {
    name: 'escalations',
    description: 'List orders currently flagged for follow-up',
  },
  {
    name: 'last_received',
    description: 'When Shopify last sent us anything',
  },
  {
    name: 'diagnose',
    description: 'Check every part of the pipeline is working',
  },
  {
    name: 'customer',
    description: 'Look up a customer profile and their order history',
    options: [
      {
        name: 'query',
        description: 'Email address or Shopify customer id',
        type: OPTION.STRING,
        required: true,
      },
    ],
  },
  {
    name: 'test_order',
    description: 'Send a fake order through the pipeline to check it works',
    options: [
      {
        name: 'type',
        description: 'Which kind to simulate (default: shipping)',
        type: OPTION.STRING,
        required: false,
        choices: [
          { name: 'shipping', value: 'shipping' },
          { name: 'onsite', value: 'onsite' },
        ],
      },
    ],
  },
  {
    name: 'ship',
    description: 'Mark an order as shipped',
    options: [
      {
        name: 'order_number',
        description: 'Order number (1042), reference code (A36CF), or Shopify id',
        type: OPTION.STRING,
        required: true,
      },
      {
        name: 'tracking',
        description: 'Tracking number, if you have one',
        type: OPTION.STRING,
        required: false,
      },
    ],
  },
  {
    name: 'clear_tests',
    description: 'Remove every test order from the log',
  },
];

const base = guildId
  ? `https://discord.com/api/v10/applications/${applicationId}/guilds/${guildId}/commands`
  : `https://discord.com/api/v10/applications/${applicationId}/commands`;

async function call(method, body) {
  const response = await fetch(base, {
    method,
    headers: {
      authorization: `Bot ${botToken}`,
      'content-type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });

  const text = await response.text();
  if (!response.ok) {
    if (response.status === 401) fail('Discord rejected the bot token (401). Reset it in the Developer Portal.');
    fail(`Discord returned ${response.status}: ${text.slice(0, 600)}`);
  }
  return text ? JSON.parse(text) : null;
}

if (listOnly) {
  const existing = await call('GET');
  if (!existing.length) console.log('No commands registered.');
  for (const command of existing) {
    const args = (command.options || []).map((o) => (o.required ? `<${o.name}>` : `[${o.name}]`)).join(' ');
    console.log(`/${command.name} ${args}`.trim().padEnd(46) + command.description);
  }
  process.exit(0);
}

if (clear) {
  await call('PUT', []);
  console.log(`✓ Cleared all ${guildId ? `guild ${guildId}` : 'global'} commands.`);
  process.exit(0);
}

// PUT replaces the whole set, so removed commands disappear rather than linger.
const result = await call('PUT', COMMANDS);
console.log(`✓ Registered ${result.length} commands ${guildId ? `in guild ${guildId}` : 'globally'}:\n`);
for (const command of result) console.log(`  /${command.name}`);
if (!guildId) {
  console.log('\nGlobal commands can take up to an hour to appear.');
  console.log('For instant testing: npm run register-commands -- --guild <server id>');
}
