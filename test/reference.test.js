import { test } from 'node:test';
import assert from 'node:assert/strict';
import { referenceFor, isReference, TOTAL_CODES, SCRAMBLE } from '../src/reference.js';

test('the code space is 26 x 10 x 10 x 26 x 26', () => {
  assert.equal(TOTAL_CODES, 1_757_600);
});

test('codes match [letter][digit][digit][letter][letter]', () => {
  for (const id of [0, 1, 42, 999, 5678901234567n]) {
    const code = referenceFor(id);
    assert.match(code, /^[A-Z]\d\d[A-Z]{2}$/, `${id} -> ${code}`);
  }
});

test('the mapping is bijective across the entire space', () => {
  // Random codes would collide long before this; the whole point of the
  // multiply-and-encode scheme is that these 1.76M ids give 1.76M codes.
  const seen = new Set();
  for (let id = 0; id < TOTAL_CODES; id++) seen.add(referenceFor(id));
  assert.equal(seen.size, TOTAL_CODES, 'every id produced a distinct code');
});

test('the scramble constant is coprime to the code space', () => {
  // 1,757,600 = 2^5 x 5^2 x 13^3, so the multiplier must avoid 2, 5 and 13
  // or the mapping stops being one-to-one.
  for (const factor of [2, 5, 13]) {
    assert.notEqual(SCRAMBLE % factor, 0, `SCRAMBLE is divisible by ${factor}`);
  }
});

test('the same order always gets the same code', () => {
  assert.equal(referenceFor(12345), referenceFor(12345));
  assert.equal(referenceFor('12345'), referenceFor(12345));
  assert.equal(referenceFor(12345n), referenceFor(12345));
});

test('consecutive orders do not produce consecutive codes', () => {
  // Otherwise anyone seeing two codes could read off your order volume.
  const codes = [1, 2, 3, 4, 5].map(referenceFor);
  const firstLetters = new Set(codes.map((code) => code[0]));
  assert.ok(firstLetters.size > 1, `too predictable: ${codes.join(', ')}`);
});

test('handles real Shopify order ids, which exceed 32 bits', () => {
  assert.match(referenceFor(5678901234567), /^[A-Z]\d\d[A-Z]{2}$/);
  assert.equal(referenceFor(5678901234567), referenceFor(5678901234567n));
});

test('wraps rather than failing past the end of the space', () => {
  assert.equal(referenceFor(0), referenceFor(TOTAL_CODES));
  assert.match(referenceFor(TOTAL_CODES * 3 + 7), /^[A-Z]\d\d[A-Z]{2}$/);
});

test('returns null when there is no order id', () => {
  assert.equal(referenceFor(null), null);
  assert.equal(referenceFor(undefined), null);
  assert.equal(referenceFor(''), null);
});

test('recognises well-formed codes and rejects lookalikes', () => {
  assert.equal(isReference('A36CF'), true);
  assert.equal(isReference('a36cf'), true, 'case insensitive');
  assert.equal(isReference(' A36CF '), true, 'tolerates padding');
  assert.equal(isReference('1042'), false);
  assert.equal(isReference('#1042'), false);
  assert.equal(isReference('A3CCF'), false, 'digits must be digits');
  assert.equal(isReference('A36C'), false, 'too short');
  assert.equal(isReference('A36CFF'), false, 'too long');
  assert.equal(isReference(''), false);
  assert.equal(isReference(null), false);
});

test('the documented example is a valid code', () => {
  assert.equal(isReference('A36CF'), true);
});
