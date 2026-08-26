import process from 'node:process';
import { loadConfig, loadDotEnv } from './config.js';
import { createServer } from './server.js';
import { createPool, createStore } from './store.js';
import { createGateway } from './gateway.js';
import { createSummarizer } from './claude.js';

loadDotEnv();

let config;
try {
  config = loadConfig();
} catch (error) {
  console.error(`[startup] ${error.message}`);
  process.exit(1);
}

const pool = createPool(config);
const store = createStore(pool);

// Refuse to start without a working purchase log — running without it would
// silently drop the durability guarantee the whole design rests on.
try {
  await store.migrate();
  console.log('[startup] purchase log ready');
} catch (error) {
  console.error(`[startup] could not reach the database: ${error.message}`);
  console.error('[startup] check DATABASE_URL (and DATABASE_SSL for managed Postgres)');
  process.exit(1);
}

// Transcript summaries are optional: without a key the app still collects
// transcripts and still hands them back as text, it just cannot summarise.
let summarizer = null;
if (config.anthropicApiKey) {
  summarizer = createSummarizer({
    apiKey: config.anthropicApiKey,
    model: config.claudeModel,
    effort: config.claudeEffort,
  });
  console.log(`[startup] /summarize using ${config.claudeModel} (effort: ${config.claudeEffort})`);
} else {
  console.log('[startup] /summarize disabled (no ANTHROPIC_API_KEY)');
}

const server = createServer(config, { store, summarizer });

/**
 * Slash commands arrive one of two ways.
 *
 * Gateway mode holds an outbound WebSocket to Discord, so nothing needs to be
 * reachable from the internet — the right choice when the app runs on a phone,
 * a laptop, or anywhere behind NAT. It needs only the bot token.
 *
 * The HTTP endpoint is the alternative and needs a public HTTPS URL plus an
 * Interactions Endpoint URL configured in the Discord portal. It stays
 * available; set DISCORD_GATEWAY=false to use it instead.
 *
 * Shopify webhooks always need the public URL — Shopify only pushes.
 */
let gateway = null;
if (config.useGateway && config.discordBotToken) {
  console.log('[startup] slash commands over gateway — no public URL needed');
  gateway = createGateway({
    token: config.discordBotToken,
    async onInteraction(interaction) {
      // Type 2 is a slash command; ignore components and autocomplete.
      if (interaction.type !== 2) return;
      await server.commandRunner.ack(interaction);
      await server.commandRunner.run(interaction);
    },
  });
  // A gateway problem must never stop order notifications, which are the
  // job that matters.
  gateway.start().catch((error) => {
    console.error(`[gateway] could not start: ${error.message}`);
    console.error('[gateway] order notifications are unaffected');
  });
} else if (config.discordPublicKey) {
  console.log(`[startup] slash commands over HTTP at ${config.interactionsPath}`);
  console.log('[startup] set the Interactions Endpoint URL in the Discord portal');
} else if (config.discordBotToken && !config.useGateway) {
  console.log('[startup] slash commands disabled (DISCORD_GATEWAY=false and no public key)');
}

server.listen(config.port, () => {
  console.log(`[startup] listening on http://localhost:${config.port}${config.path}`);
  console.log(`[startup] customer details: ${config.showCustomer ? 'shown' : 'hidden'}`);
  console.log(`[startup] batching backlogs deeper than ${config.batchThreshold}`);
  if (config.shopDomain) console.log(`[startup] locked to shop: ${config.shopDomain}`);
});

let shuttingDown = false;
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[shutdown] ${signal} received`);
    server.close();
    gateway?.stop();
    // Drain whatever is queued so a deploy does not swallow pending
    // notifications. The rows are already safe in Postgres either way.
    await server.queue.idle();
    await store.close().catch(() => {});
    console.log('[shutdown] done');
    process.exit(0);
  });
}
