import http from 'node:http';
import { verifyShopifyHmac } from './shopify.js';
import { buildDiscordMessage, buildBatchMessage } from './format.js';
import { sendToDiscord } from './discord.js';
import { createQueue } from './queue.js';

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

  const handler = async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

    if (req.method === 'GET' && (url.pathname === '/health' || url.pathname === '/')) {
      return send(res, 200, `ok queue=${queue.depth}`);
    }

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
