import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createQueue } from '../src/queue.js';

const quiet = { info() {}, warn() {}, error() {} };
const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

test('delivers queued items in order', async () => {
  const seen = [];
  const queue = createQueue({ deliver: async (item) => { seen.push(item); }, log: quiet });

  queue.push('a');
  queue.push('b');
  queue.push('c');
  await queue.idle();

  assert.deepEqual(seen, ['a', 'b', 'c']);
});

test('never runs two deliveries concurrently', async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  const queue = createQueue({
    log: quiet,
    deliver: async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await tick(5);
      inFlight -= 1;
    },
  });

  for (let i = 0; i < 20; i++) queue.push(i);
  await queue.idle();

  assert.equal(maxInFlight, 1, 'serial delivery is what applies backpressure');
});

test('a failing delivery does not stall the queue', async () => {
  const seen = [];
  const queue = createQueue({
    log: quiet,
    deliver: async (item) => {
      if (item === 'bad') throw new Error('boom');
      seen.push(item);
    },
  });

  queue.push('good-1');
  queue.push('bad');
  queue.push('good-2');
  await queue.idle();

  assert.deepEqual(seen, ['good-1', 'good-2']);
});

test('collapses a deep backlog into one batch', async () => {
  const singles = [];
  const batches = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });

  const queue = createQueue({
    log: quiet,
    batchThreshold: 5,
    deliver: async (item) => { singles.push(item); await gate; },
    deliverBatch: async (items) => { batches.push(items.length); },
  });

  // The first item starts delivering and blocks, letting a backlog build.
  queue.push(0);
  await tick(1);
  for (let i = 1; i <= 12; i++) queue.push(i);

  release();
  await queue.idle();

  assert.equal(singles.length, 1, 'only the in-flight item went out individually');
  assert.deepEqual(batches, [12], 'the rest collapsed into a single summary');
});

test('drains one at a time while the backlog stays shallow', async () => {
  const singles = [];
  const batches = [];
  const queue = createQueue({
    log: quiet,
    batchThreshold: 5,
    deliver: async (item) => { singles.push(item); },
    deliverBatch: async (items) => { batches.push(items.length); },
  });

  queue.push('a');
  await queue.idle();
  queue.push('b');
  await queue.idle();

  assert.deepEqual(singles, ['a', 'b']);
  assert.equal(batches.length, 0);
});

test('drops items past max depth instead of growing without bound', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const queue = createQueue({
    log: quiet,
    maxDepth: 3,
    deliver: async () => { await gate; },
  });

  queue.push('in-flight');
  await tick(1);

  assert.equal(queue.push('a'), true);
  assert.equal(queue.push('b'), true);
  assert.equal(queue.push('c'), true);
  assert.equal(queue.push('d'), false, 'past max depth');
  assert.equal(queue.dropped, 1);

  release();
  await queue.idle();
});
