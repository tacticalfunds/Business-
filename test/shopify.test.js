import { test } from 'node:test';
import assert from 'node:assert/strict';
import { verifyShopifyHmac, signBody, createDedupe } from '../src/shopify.js';

const SECRET = 'shpss_test_secret';

test('accepts a correctly signed body', () => {
  const body = Buffer.from(JSON.stringify({ id: 1, total_price: '10.00' }));
  assert.equal(verifyShopifyHmac(body, signBody(body, SECRET), SECRET), true);
});

test('rejects a tampered body', () => {
  const body = Buffer.from(JSON.stringify({ id: 1, total_price: '10.00' }));
  const hmac = signBody(body, SECRET);
  const tampered = Buffer.from(JSON.stringify({ id: 1, total_price: '0.01' }));
  assert.equal(verifyShopifyHmac(tampered, hmac, SECRET), false);
});

test('rejects a signature made with the wrong secret', () => {
  const body = Buffer.from('{}');
  assert.equal(verifyShopifyHmac(body, signBody(body, 'other_secret'), SECRET), false);
});

test('rejects missing, empty and malformed signatures', () => {
  const body = Buffer.from('{}');
  assert.equal(verifyShopifyHmac(body, undefined, SECRET), false);
  assert.equal(verifyShopifyHmac(body, '', SECRET), false);
  assert.equal(verifyShopifyHmac(body, 'not-base64!!', SECRET), false);
  assert.equal(verifyShopifyHmac(body, 'c2hvcnQ=', SECRET), false);
});

test('dedupe lets the first delivery through and blocks retries', () => {
  const dedupe = createDedupe();
  assert.equal(dedupe.check('abc'), true);
  assert.equal(dedupe.check('abc'), false);
  assert.equal(dedupe.check('def'), true);
});

test('dedupe forgets entries after the TTL', () => {
  const dedupe = createDedupe({ ttlMs: 1000 });
  const now = Date.now();
  assert.equal(dedupe.check('abc', now), true);
  assert.equal(dedupe.check('abc', now + 500), false);
  assert.equal(dedupe.check('abc', now + 1500), true);
});

test('dedupe passes through deliveries with no webhook id', () => {
  const dedupe = createDedupe();
  assert.equal(dedupe.check(''), true);
  assert.equal(dedupe.check(''), true);
});
