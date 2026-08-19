import http from 'node:http';
import { verifyShopifyHmac, createDedupe } from './shopify.js';
import { buildDiscordMessage } from './format.js';
import { sendToDiscord } from './discord.js';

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

export function createServer(config, { log = console, send: deliver = sendToDiscord } = {}) {
  const dedupe = createDedupe();

  const handler = async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

    if (req.method === 'GET' && (url.pathname === '/health' || url.pathname === '/')) {
      return send(res, 200, 'ok');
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

    // Shopify expects a 2xx within 5 seconds or it retries the delivery, so
    // acknowledge first and talk to Discord afterwards.
    send(res, 200, 'ok');

    if (!dedupe.check(webhookId)) {
      log.info(`[webhook] ${topic} ${webhookId} already handled, skipping`);
      return;
    }

    const message = buildDiscordMessage(order, {
      topic,
      shopDomain: shopDomain || config.shopDomain,
      showCustomer: config.showCustomer,
      maxLineItems: config.maxLineItems,
      mentionRoleId: config.mentionRoleId,
    });

    const delivered = await deliver(config.discordWebhookUrl, message, { log });
    log.info(
      `[webhook] ${topic} ${order.name || order.id || ''} -> Discord ${delivered ? 'ok' : 'FAILED'}`
    );
  };

  return http.createServer((req, res) => {
    handler(req, res).catch((error) => {
      log.error(`[server] unhandled error: ${error.stack || error.message}`);
      if (!res.headersSent) send(res, 500, 'Internal error');
    });
  });
}
