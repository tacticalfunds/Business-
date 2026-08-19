import crypto from 'node:crypto';

/**
 * Verifies the X-Shopify-Hmac-Sha256 header against the *raw* request body.
 * The body must be the exact bytes Shopify sent — parsing and re-serializing
 * the JSON first will change the bytes and break the signature.
 *
 * @param {Buffer} rawBody
 * @param {string|undefined} hmacHeader base64 digest from Shopify
 * @param {string} secret app API secret / webhook signing secret
 */
export function verifyShopifyHmac(rawBody, hmacHeader, secret) {
  if (!hmacHeader || typeof hmacHeader !== 'string') return false;

  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest();

  let received;
  try {
    received = Buffer.from(hmacHeader, 'base64');
  } catch {
    return false;
  }
  if (received.length !== expected.length) return false;

  return crypto.timingSafeEqual(received, expected);
}

/** Builds the header Shopify would send, used by tests and the test-send script. */
export function signBody(rawBody, secret) {
  return crypto.createHmac('sha256', secret).update(rawBody).digest('base64');
}

/**
 * Remembers recently seen webhook IDs. Shopify retries a webhook for up to
 * 48 hours if it does not get a 2xx quickly, and a retry carries the same
 * X-Shopify-Webhook-Id — without this, a slow response means duplicate
 * Discord messages.
 */
export function createDedupe({ ttlMs = 60 * 60 * 1000, maxEntries = 5000 } = {}) {
  const seen = new Map();

  function prune(now) {
    for (const [id, expiresAt] of seen) {
      if (expiresAt <= now) seen.delete(id);
      else break; // Map preserves insertion order, and every TTL is the same.
    }
    while (seen.size > maxEntries) {
      const oldest = seen.keys().next().value;
      seen.delete(oldest);
    }
  }

  return {
    /** @returns {boolean} true the first time an id is seen, false on repeats. */
    check(id, now = Date.now()) {
      prune(now);
      if (!id) return true; // Nothing to dedupe on; let it through.
      if (seen.has(id)) return false;
      seen.set(id, now + ttlMs);
      return true;
    },
    get size() {
      return seen.size;
    },
  };
}
