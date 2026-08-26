import process from 'node:process';
import { readFileSync } from 'node:fs';

/**
 * Minimal .env loader so the app runs with plain `node src/index.js`.
 * Real environment variables always win over the file.
 */
export function loadDotEnv(path = '.env') {
  let raw;
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    return;
  }
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = value;
  }
}

function bool(value, fallback) {
  if (value === undefined || value === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(value.toLowerCase());
}

export function loadConfig(env = process.env) {
  const missing = [];
  const discordWebhookUrl = env.DISCORD_WEBHOOK_URL?.trim();
  const shopifyWebhookSecret = env.SHOPIFY_WEBHOOK_SECRET?.trim();
  const databaseUrl = env.DATABASE_URL?.trim();

  if (!discordWebhookUrl) missing.push('DISCORD_WEBHOOK_URL');
  if (!shopifyWebhookSecret) missing.push('SHOPIFY_WEBHOOK_SECRET');
  if (!databaseUrl) missing.push('DATABASE_URL');
  if (missing.length) {
    throw new Error(
      `Missing required environment variable(s): ${missing.join(', ')}. ` +
        'Copy .env.example to .env and fill it in.'
    );
  }

  if (!/^https:\/\/(discord\.com|discordapp\.com)\/api\/webhooks\//.test(discordWebhookUrl)) {
    throw new Error(
      'DISCORD_WEBHOOK_URL does not look like a Discord webhook URL ' +
        '(expected https://discord.com/api/webhooks/<id>/<token>).'
    );
  }

  return {
    port: Number(env.PORT || 3000),
    path: env.WEBHOOK_PATH || '/webhooks/shopify',
    discordWebhookUrl,
    shopifyWebhookSecret,
    // Only accept webhooks from this shop, if set. Leave blank to accept any
    // shop whose payload passes HMAC verification.
    shopDomain: env.SHOPIFY_STORE_DOMAIN?.trim() || '',
    showCustomer: bool(env.SHOW_CUSTOMER, true),
    maxLineItems: Number(env.MAX_LINE_ITEMS || 10),
    mentionRoleId: env.DISCORD_MENTION_ROLE_ID?.trim() || '',

    // Durable purchase log. Written before the webhook is acknowledged, so a
    // write failure lets Shopify redeliver instead of silently losing a sale.
    databaseUrl,
    // Managed Postgres (Railway, Render, Fly, Heroku) terminates TLS with a
    // certificate the container does not have a CA for; sslmode=require in the
    // URL or DATABASE_SSL=true relaxes verification for that hop.
    databaseSsl: bool(env.DATABASE_SSL, /[?&]sslmode=require/.test(databaseUrl)),
    databasePoolSize: Number(env.DATABASE_POOL_SIZE || 5),

    // Backlog depth at which per-order messages collapse into one summary.
    batchThreshold: Number(env.BATCH_THRESHOLD || 10),

    // Slash commands. Optional — without these the app still posts order
    // notifications, it just does not answer commands.
    discordApplicationId: env.DISCORD_APPLICATION_ID?.trim() || '',
    discordPublicKey: env.DISCORD_PUBLIC_KEY?.trim() || '',
    discordBotToken: env.DISCORD_BOT_TOKEN?.trim() || '',
    interactionsPath: env.INTERACTIONS_PATH || '/interactions',
    escalationRoleId: env.DISCORD_ESCALATION_ROLE_ID?.trim() || '',

    // Receive slash commands over an outbound WebSocket instead of an HTTP
    // endpoint. No public URL, no Interactions Endpoint URL to configure.
    // Default on whenever a bot token is present.
    useGateway: bool(env.DISCORD_GATEWAY, true),

    // Conversation transcripts. No privileged intent is involved: messages
    // only ever arrive through a message context menu command, which carries
    // the message the person picked.
    transcriptMaxMessages: Number(env.TRANSCRIPT_MAX_MESSAGES || 5000),

    // Claude, for summarising a transcript. Without a key transcripts still
    // collect and still download as text; only the summary is out.
    anthropicApiKey: env.ANTHROPIC_API_KEY?.trim() || '',
    claudeModel: env.CLAUDE_MODEL?.trim() || 'claude-opus-5',
    claudeEffort: env.CLAUDE_EFFORT?.trim() || 'high',
  };
}
