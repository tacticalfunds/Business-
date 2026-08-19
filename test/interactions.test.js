import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  publicKeyFromHex,
  verifyInteractionSignature,
  optionsOf,
  invokerOf,
} from '../src/interactions.js';

const keyPair = crypto.generateKeyPairSync('ed25519');
const publicHex = keyPair.publicKey.export({ type: 'spki', format: 'der' }).subarray(12).toString('hex');
const publicKey = publicKeyFromHex(publicHex);

const sign = (timestamp, body) =>
  crypto.sign(null, Buffer.concat([Buffer.from(timestamp), body]), keyPair.privateKey).toString('hex');

test('accepts a correctly signed interaction', () => {
  const body = Buffer.from(JSON.stringify({ type: 1 }));
  const ts = '1700000000';
  assert.equal(verifyInteractionSignature(body, sign(ts, body), ts, publicKey), true);
});

test('rejects a tampered body', () => {
  const body = Buffer.from(JSON.stringify({ type: 1 }));
  const ts = '1700000000';
  const signature = sign(ts, body);
  const tampered = Buffer.from(JSON.stringify({ type: 2 }));
  assert.equal(verifyInteractionSignature(tampered, signature, ts, publicKey), false);
});

test('rejects a replayed signature under a different timestamp', () => {
  const body = Buffer.from(JSON.stringify({ type: 1 }));
  const signature = sign('1700000000', body);
  assert.equal(verifyInteractionSignature(body, signature, '1700000001', publicKey), false);
});

test('rejects a signature from a different key', () => {
  const other = crypto.generateKeyPairSync('ed25519');
  const body = Buffer.from('{}');
  const ts = '1700000000';
  const signature = crypto
    .sign(null, Buffer.concat([Buffer.from(ts), body]), other.privateKey)
    .toString('hex');
  assert.equal(verifyInteractionSignature(body, signature, ts, publicKey), false);
});

test('rejects missing, malformed and wrong-length signatures', () => {
  const body = Buffer.from('{}');
  const ts = '1700000000';
  assert.equal(verifyInteractionSignature(body, undefined, ts, publicKey), false);
  assert.equal(verifyInteractionSignature(body, '', ts, publicKey), false);
  assert.equal(verifyInteractionSignature(body, 'zzzz', ts, publicKey), false);
  assert.equal(verifyInteractionSignature(body, 'ab'.repeat(10), ts, publicKey), false);
  assert.equal(verifyInteractionSignature(body, sign(ts, body), undefined, publicKey), false);
});

test('rejects a public key that is not 32 bytes', () => {
  assert.throws(() => publicKeyFromHex('abcd'), /64 hex characters/);
});

test('reads command options and invoker', () => {
  const interaction = {
    data: { name: 'export', options: [{ name: 'group_by', value: 'vendor' }, { name: 'days', value: 30 }] },
    member: { user: { id: '42', global_name: 'Sam' } },
  };
  assert.deepEqual(optionsOf(interaction), { group_by: 'vendor', days: 30 });
  assert.deepEqual(invokerOf(interaction), { id: '42', name: 'Sam' });

  assert.deepEqual(optionsOf({ data: { name: 'view_queue' } }), {});
  assert.deepEqual(invokerOf({ user: { id: '7', username: 'dm-user' } }), { id: '7', name: 'dm-user' });
  assert.equal(invokerOf({}).name, 'unknown');
});
