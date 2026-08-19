import http from 'node:http';
import { verifyShopifyHmac } from './shopify.js';
import { buildDiscordMessage, buildBatchMessage } from './format.js';
import { sendToDiscord } from './discord.js';
import { createQueue } from './queue.js';
import { COMMANDS } from './commands.js';
import {
  INTERACTION,
  RESPONSE,
  EPHEMERAL,
  publicKeyFromHex,
  verifyInteractionSignature,
  optionsOf,
  invokerOf,
  followUp,
  followUpWithFile,
} from './interactions.js';

const MAX_BODY_BYTES = 2 * 1024 * 1024; // Shopify order payloads are well under this.

function readRawBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error('Payload too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function send(res, status, body = '') {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' });
  res.end(body);
}

export function createServer(config, { store, log = console, send: deliver = sendToDiscord } = {}) {
  if (!store) throw new Error('createServer requires a store');

  const queue = createQueue({
    batchThreshold: config.batchThreshold,
    log,
    async deliver({ order, topic, shopDomain, rowId }) {
      const message = buildDiscordMessage(order, {
        topic,
        shopDomain: shopDomain || config.shopDomain,
        showCustomer: config.showCustomer,
        maxLineItems: config.maxLineItems,
        mentionRoleId: config.mentionRoleId,
      });
      const ok = await deliver(config.discordWebhookUrl, message, { log });
      if (ok) await store.markNotified(rowId).catch(() => {});
      log.info(`[deliver] ${topic} ${order.name || order.id || ''} -> ${ok ? 'ok' : 'FAILED'}`);
    },
    async deliverBatch(items) {
      const message = buildBatchMessage(
        items.map((item) => item.order),
        { shopDomain: config.shopDomain }
      );
      const ok = await deliver(config.discordWebhookUrl, message, { log });
      if (ok) {
        await Promise.all(items.map((item) => store.markNotified(item.rowId).catch(() => {})));
      }
      log.info(`[deliver] batch of ${items.length} -> ${ok ? 'ok' : 'FAILED'}`);
    },
  });

  // Slash commands are optional; without a public key the endpoint is off.
  const interactionsKey = config.discordPublicKey
    ? publicKeyFromHex(config.discordPublicKey)
    : null;

  function json(res, status, body) {
    const payload = JSON.stringify(body);
    res.writeHead(status, {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(payload),
    });
    res.end(payload);
  }

  /**
   * Runs a command after its interaction has been acknowledged. Discord allows
   * 3 seconds to acknowledge and 15 minutes to follow up, so every command
   * defers first and answers here.
   */
  async function runCommand(interaction) {
    const name = interaction.data?.name;
    const handler = COMMANDS[name];
    const token = interaction.token;

    if (!handler) {
      await followUp(config.discordApplicationId, token, {
        content: `Unknown command \`/${name}\`.`,
        flags: EPHEMERAL,
      });
      return;
    }

    const options = optionsOf(interaction);
    const invoker = invokerOf(interaction);
    const started = Date.now();

    try {
      const result = await handler({ store, queue, config, options, invoker });

      if (result?.file) {
        await followUpWithFile(config.discordApplicationId, token, result.message, result.file);
      } else {
        await followUp(config.discordApplicationId, token, result);
      }

      await store
        .logCommand({ command: name, invoker, options, ok: true, durationMs: Date.now() - started })
        .catch(() => {});
      log.info(`[command] /${name} by ${invoker.name} (${Date.now() - started}ms)`);
    } catch (error) {
      await store
        .logCommand({
          command: name,
          invoker,
          options,
          ok: false,
          error: error.message,
          durationMs: Date.now() - started,
        })
        .catch(() => {});
      throw error;
    }
  }

  async function handleInteractions(req, res) {
    if (req.method !== 'POST') return send(res, 405, 'Method not allowed');
    if (!interactionsKey) return send(res, 404, 'Slash commands are not configured');

    let rawBody;
    try {
      rawBody = await readRawBody(req);
    } catch (error) {
      return send(res, error.statusCode || 400, 'Bad request');
    }

    // Discord probes a new endpoint with deliberately invalid signatures and
    // will not enable it unless those are rejected with a 401.
    const valid = verifyInteractionSignature(
      rawBody,
      req.headers['x-signature-ed25519'],
      req.headers['x-signature-timestamp'],
      interactionsKey
    );
    if (!valid) {
      log.warn('[interaction] rejected: bad signature');
      return send(res, 401, 'invalid request signature');
    }

    let interaction;
    try {
      interaction = JSON.parse(rawBody.toString('utf8'));
    } catch {
      return send(res, 400, 'Invalid JSON');
    }

    if (interaction.type === INTERACTION.PING) {
      return json(res, 200, { type: RESPONSE.PONG });
    }

    if (interaction.type !== INTERACTION.COMMAND) {
      return json(res, 200, { type: RESPONSE.PONG });
    }

    // Acknowledge inside Discord's 3 second window, then do the work.
    const name = interaction.data?.name;
    // These answer privately — ops noise, or personal data.
    const quiet = ['view_queue', 'search_order', 'customer', 'diagnose', 'last_received', 'escalations'].includes(name);
    json(res, 200, {
      type: RESPONSE.DEFERRED,
      data: quiet ? { flags: EPHEMERAL } : {},
    });

    runCommand(interaction).catch(async (error) => {
      log.error(`[command] /${name} failed: ${error.stack || error.message}`);
      await followUp(config.discordApplicationId, interaction.token, {
        content: `\`/${name}\` failed: ${error.message}`,
        flags: EPHEMERAL,
      }).catch(() => {});
    });
  }

  const handler = async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

    if (req.method === 'GET' && (url.pathname === '/health' || url.pathname === '/')) {
      return send(res, 200, `ok queue=${queue.depth}`);
    }

    if (url.pathname === config.interactionsPath) return handleInteractions(req, res);

    if (url.pathname !== config.path) return send(res, 404, 'Not found');
    if (req.method !== 'POST') return send(res, 405, 'Method not allowed');

    let rawBody;
    try {
      rawBody = await readRawBody(req);
    } catch (error) {
      return send(res, error.statusCode || 400, 'Bad request');
    }

    const hmac = req.headers['x-shopify-hmac-sha256'];
    if (!verifyShopifyHmac(rawBody, hmac, config.shopifyWebhookSecret)) {
      log.warn('[webhook] rejected: HMAC verification failed');
      return send(res, 401, 'Unauthorized');
    }

    const shopDomain = String(req.headers['x-shopify-shop-domain'] || '');
    if (config.shopDomain && shopDomain !== config.shopDomain) {
      log.warn(`[webhook] rejected: unexpected shop domain "${shopDomain}"`);
      return send(res, 401, 'Unauthorized');
    }

    const topic = String(req.headers['x-shopify-topic'] || 'orders/create');
    const webhookId = String(req.headers['x-shopify-webhook-id'] || '');

    let order;
    try {
      order = JSON.parse(rawBody.toString('utf8'));
    } catch {
      return send(res, 400, 'Invalid JSON');
    }

    // Persist BEFORE acknowledging. Shopify retries a non-2xx for up to 48
    // hours, so a failed write must not be acked — that retry is the only
    // thing standing between a database blip and a lost purchase record.
    let record;
    try {
      record = await store.record({ webhookId, topic, shopDomain, order, rawBody });
    } catch (error) {
      log.error(`[webhook] could not record purchase, asking Shopify to retry: ${error.message}`);
      return send(res, 500, 'Could not record purchase');
    }

    // Now it is safe to ack. Shopify expects a 2xx within 5 seconds and
    // Discord can be slower than that, so delivery happens off the response.
    send(res, 200, 'ok');

    if (!record.stored) {
      log.info(`[webhook] ${topic} ${webhookId} already recorded, skipping notification`);
      return;
    }

    // Profile upsert is deliberately after the ack and outside the durability
    // guarantee: it is derived data, rebuildable from the log at any time, so
    // a failure here must not cost us the purchase record.
    store
      .upsertCustomer({ shopDomain, order })
      .catch((error) => log.error(`[customer] profile upsert failed: ${error.message}`));

    queue.push({ order, topic, shopDomain, rowId: record.id });
  };

  const server = http.createServer((req, res) => {
    handler(req, res).catch((error) => {
      log.error(`[server] unhandled error: ${error.stack || error.message}`);
      if (!res.headersSent) send(res, 500, 'Internal error');
    });
  });

  server.queue = queue;
  return server;
}
