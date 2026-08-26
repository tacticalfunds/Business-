#!/usr/bin/env node
/**
 * Checks every part of the setup and tells you what is missing.
 *
 *   npm run doctor
 *
 * Read-only: it never posts to your Discord channel and never changes
 * anything in Shopify.
 */
import process from 'node:process';
import { existsSync } from 'node:fs';
import { loadDotEnv } from '../src/config.js';
import { createPool, createStore } from '../src/store.js';

loadDotEnv();

const results = [];
const ok = (label, detail) => results.push({ level: 'ok', label, detail });
const warn = (label, detail) => results.push({ level: 'warn', label, detail });
const bad = (label, detail) => results.push({ level: 'bad', label, detail });

const env = process.env;
const has = (name) => Boolean(env[name]?.trim());

/* ── 1. Configuration ─────────────────────────────────────────────────── */

if (!existsSync('.env')) {
  warn('.env file', 'not found — copy .env.example to .env (env vars may still be set another way)');
} else {
  ok('.env file', 'found');
}

const required = ['DISCORD_WEBHOOK_URL', 'SHOPIFY_WEBHOOK_SECRET', 'DATABASE_URL'];
const missing = required.filter((name) => !has(name));
if (missing.length) {
  bad('Required settings', `missing ${missing.join(', ')}`);
} else {
  ok('Required settings', 'all present');
}

/* ── 2. Database ──────────────────────────────────────────────────────── */

let store = null;
if (has('DATABASE_URL')) {
  try {
    store = createStore(
      createPool({
        databaseUrl: env.DATABASE_URL.trim(),
        databaseSsl: /[?&]sslmode=require/.test(env.DATABASE_URL) || env.DATABASE_SSL === 'true',
      })
    );
    await store.migrate();
    const last = await store.lastReceived();
    const customers = await store.customerCount();
    ok('Database', 'reachable, tables ready');

    if (!last) {
      warn('Orders recorded', 'none yet — nothing has arrived from Shopify');
    } else {
      const hours = (Date.now() - new Date(last.received_at).getTime()) / 3_600_000;
      const when = hours < 1 ? 'less than an hour ago' : `${Math.round(hours)}h ago`;
      const line = `last was ${last.topic} ${when}`;
      if (hours > 24) warn('Orders recorded', `${line} — check the webhook is still registered`);
      else ok('Orders recorded', line);
    }
    ok('Customer profiles', `${customers} on file`);
  } catch (error) {
    bad('Database', `${error.message} — check DATABASE_URL (and DATABASE_SSL for managed Postgres)`);
  }
}

/* ── 3. Discord webhook ───────────────────────────────────────────────── */

const webhookUrl = env.DISCORD_WEBHOOK_URL?.trim();
if (webhookUrl) {
  if (!/^https:\/\/(discord\.com|discordapp\.com)\/api\/webhooks\/\d+\/[\w-]+$/.test(webhookUrl)) {
    bad('Discord webhook', 'does not look like a webhook URL (expected .../api/webhooks/<id>/<token>)');
  } else {
    try {
      // GET returns the webhook's details without posting anything to the channel.
      const response = await fetch(webhookUrl);
      if (response.ok) {
        const hook = await response.json();
        ok('Discord webhook', `valid — posts as "${hook.name}" in channel ${hook.channel_id}`);
      } else if (response.status === 401 || response.status === 404) {
        bad('Discord webhook', 'Discord rejected it — it was probably deleted or regenerated');
      } else {
        warn('Discord webhook', `Discord returned ${response.status}`);
      }
    } catch (error) {
      warn('Discord webhook', `could not reach Discord: ${error.message}`);
    }
  }
}

/* ── 4. Shopify webhook subscription ──────────────────────────────────── */

const shopDomain = env.SHOPIFY_STORE_DOMAIN?.trim();
const adminToken = env.SHOPIFY_ADMIN_TOKEN?.trim();
const publicUrl = env.PUBLIC_URL?.trim();
const webhookPath = env.WEBHOOK_PATH || '/webhooks/shopify';

if (!shopDomain) {
  warn('Shop domain', 'SHOPIFY_STORE_DOMAIN not set — the app will accept any shop that passes HMAC');
} else {
  ok('Shop domain', shopDomain);
}

if (!adminToken) {
  warn('Shopify subscription', 'SHOPIFY_ADMIN_TOKEN not set, cannot check (fine if you registered the webhook in the admin UI)');
} else if (!shopDomain) {
  warn('Shopify subscription', 'need SHOPIFY_STORE_DOMAIN to check');
} else {
  try {
    const apiVersion = env.SHOPIFY_API_VERSION || '2026-01';
    const response = await fetch(`https://${shopDomain}/admin/api/${apiVersion}/graphql.json`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-Shopify-Access-Token': adminToken },
      body: JSON.stringify({
        query: `{ webhookSubscriptions(first: 50) { edges { node { topic
                  endpoint { __typename ... on WebhookHttpEndpoint { callbackUrl } } } } } }`,
      }),
    });

    if (!response.ok) {
      bad('Shopify subscription', `Admin API returned ${response.status} — check SHOPIFY_ADMIN_TOKEN`);
    } else {
      const body = await response.json();
      if (body.errors?.length) {
        bad('Shopify subscription', body.errors.map((e) => e.message).join('; '));
      } else {
        const subs = body.data.webhookSubscriptions.edges.map((edge) => ({
          topic: edge.node.topic,
          url: edge.node.endpoint?.callbackUrl || '',
        }));

        if (!subs.length) {
          bad('Shopify subscription', 'none registered — run `npm run register-webhooks`');
        } else {
          const expected = publicUrl ? new URL(webhookPath, publicUrl).toString() : null;
          const pointingHere = expected ? subs.filter((s) => s.url === expected) : [];

          if (!expected) {
            warn('Shopify subscription', `${subs.length} registered, but PUBLIC_URL is not set so I cannot confirm they point here`);
          } else if (!pointingHere.length) {
            bad('Shopify subscription', `${subs.length} registered, none pointing at ${expected}`);
          } else {
            ok('Shopify subscription', `${pointingHere.map((s) => s.topic).join(', ')} → ${expected}`);
          }
        }
      }
    }
  } catch (error) {
    warn('Shopify subscription', `could not reach Shopify: ${error.message}`);
  }
}

/* ── 5. Slash commands (optional) ─────────────────────────────────────── */

const appId = env.DISCORD_APPLICATION_ID?.trim();
const botToken = env.DISCORD_BOT_TOKEN?.trim();
const publicKey = env.DISCORD_PUBLIC_KEY?.trim();

const gatewayMode = !['0', 'false', 'no', 'off'].includes((env.DISCORD_GATEWAY || '').toLowerCase());

if (!appId && !botToken && !publicKey) {
  ok('Slash commands', 'not configured (optional — notifications work without them)');
} else if (gatewayMode && botToken) {
  // Gateway mode holds an outbound socket, so there is no endpoint to verify
  // and no public key involved.
  ok('Command delivery', 'gateway — no public URL or interactions endpoint needed');
  if (!appId) bad('Slash commands', 'DISCORD_APPLICATION_ID not set — replies cannot be sent');
} else {
  ok('Command delivery', 'HTTP endpoint — needs PUBLIC_URL set as the Interactions Endpoint URL');
  if (!publicKey) {
    bad('Slash commands', 'DISCORD_PUBLIC_KEY not set — the /interactions endpoint stays disabled');
  } else if (publicKey.length !== 64) {
    bad('Slash commands', `DISCORD_PUBLIC_KEY should be 64 hex characters, got ${publicKey.length}`);
  } else {
    ok('Interactions key', 'looks well-formed');
  }
}

if (appId && botToken) {
  try {
    const response = await fetch(`https://discord.com/api/v10/applications/${appId}/commands`, {
      headers: { authorization: `Bot ${botToken}` },
    });
    if (response.status === 401) {
      bad('Registered commands', 'Discord rejected the bot token');
    } else if (!response.ok) {
      warn('Registered commands', `Discord returned ${response.status}`);
    } else {
      const commands = await response.json();
      if (!commands.length) {
        warn('Registered commands', 'none — run `npm run register-commands`');
      } else {
        ok('Registered commands', commands.map((c) => `/${c.name}`).join(' '));
      }
    }
  } catch (error) {
    warn('Registered commands', `could not reach Discord: ${error.message}`);
  }
} else if (appId || botToken || publicKey) {
  warn('Registered commands', 'need DISCORD_APPLICATION_ID and DISCORD_BOT_TOKEN to check');
}

/* ── Transcripts ──────────────────────────────────────────────────────── */

if (has('ANTHROPIC_API_KEY')) {
  const model = env.CLAUDE_MODEL?.trim() || 'claude-opus-5';
  ok('Transcript summaries', `enabled (${model})`);
} else {
  warn(
    'Transcript summaries',
    'ANTHROPIC_API_KEY not set — transcripts still collect, /summarize is off'
  );
}

// The transcript commands only reach DMs when the app is user-installable, and
// a guild-only registration silently leaves them out of every DM.
if (appId && botToken) {
  try {
    const response = await fetch(
      `https://discord.com/api/v10/applications/${appId}/commands`,
      { headers: { authorization: `Bot ${botToken}` } }
    );
    if (response.ok) {
      const commands = await response.json();
      const menu = commands.find((c) => c.name === 'Add to transcript');
      if (!menu) {
        warn('Transcript commands', 'not registered — run `npm run register-commands`');
      } else if (!menu.integration_types?.includes(1)) {
        bad(
          'Transcript commands',
          'registered without user install — they will not work in DMs. ' +
            'Enable User Install in the Developer Portal, then re-register.'
        );
      } else {
        ok('Transcript commands', 'registered and user-installable');
      }
    }
  } catch {
    /* the command check above already reported an unreachable Discord */
  }
}

/* ── Report ───────────────────────────────────────────────────────────── */

const ICON = { ok: '✅', warn: '⚠️ ', bad: '❌' };
const width = Math.max(...results.map((r) => r.label.length));

console.log('');
for (const result of results) {
  console.log(`${ICON[result.level]} ${result.label.padEnd(width)}  ${result.detail}`);
}

const bads = results.filter((r) => r.level === 'bad').length;
const warns = results.filter((r) => r.level === 'warn').length;

console.log('');
if (bads) {
  console.log(`${bads} problem(s) to fix${warns ? `, ${warns} warning(s)` : ''}.`);
} else if (warns) {
  console.log(`No blockers, ${warns} warning(s) worth a look.`);
} else {
  console.log('Everything checks out.');
}

if (store) await store.close().catch(() => {});
process.exit(bads ? 1 : 0);
