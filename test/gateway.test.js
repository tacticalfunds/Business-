import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGateway } from '../src/gateway.js';

const quiet = { info() {}, warn() {}, error() {} };
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

/** A stand-in for the WebSocket, so the protocol can be driven deterministically. */
function fakeSocket() {
  const listeners = {};
  const sent = [];
  return {
    readyState: 1,
    sent,
    closed: null,
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
    send(data) { sent.push(JSON.parse(data)); },
    close(code, reason) {
      this.closed = { code, reason };
      this.readyState = 3;
      for (const fn of listeners.close || []) fn({ code, reason });
    },
    // Test helpers
    emit(payload) { for (const fn of listeners.message || []) fn({ data: JSON.stringify(payload) }); },
    opsSent() { return sent.map((p) => p.op); },
  };
}

const HELLO = { op: 10, d: { heartbeat_interval: 45_000 } };
const READY = { op: 0, s: 1, t: 'READY', d: { session_id: 'sess-1', resume_gateway_url: 'wss://resume.example', user: { username: 'shopify' } } };

test('identifies with the token after HELLO', async () => {
  const socket = fakeSocket();
  const gateway = createGateway({ token: 'bot-token', onInteraction: () => {}, log: quiet, connect: () => socket });
  await gateway.start();

  socket.emit(HELLO);
  const identify = socket.sent.find((p) => p.op === 2);
  assert.ok(identify, 'sent IDENTIFY');
  assert.equal(identify.d.token, 'bot-token');
  assert.equal(identify.d.intents, 0, 'no intents — interactions need none, so no message or member access');
  gateway.stop();
});

test('reports connected once READY arrives', async () => {
  const socket = fakeSocket();
  const gateway = createGateway({ token: 't', onInteraction: () => {}, log: quiet, connect: () => socket });
  await gateway.start();

  assert.equal(gateway.connected, false);
  socket.emit(HELLO);
  socket.emit(READY);
  assert.equal(gateway.connected, true);
  gateway.stop();
});

test('hands slash command interactions to the handler', async () => {
  const seen = [];
  const socket = fakeSocket();
  const gateway = createGateway({
    token: 't', log: quiet, connect: () => socket,
    onInteraction: (i) => { seen.push(i); },
  });
  await gateway.start();

  socket.emit(HELLO);
  socket.emit(READY);
  socket.emit({ op: 0, s: 2, t: 'INTERACTION_CREATE', d: { id: '1', type: 2, data: { name: 'diagnose' } } });
  await tick();

  assert.equal(seen.length, 1);
  assert.equal(seen[0].data.name, 'diagnose');
  gateway.stop();
});

test('a failing handler does not take the connection down', async () => {
  const socket = fakeSocket();
  const gateway = createGateway({
    token: 't', log: quiet, connect: () => socket,
    onInteraction: () => { throw new Error('handler exploded'); },
  });
  await gateway.start();

  socket.emit(HELLO);
  socket.emit(READY);
  socket.emit({ op: 0, s: 2, t: 'INTERACTION_CREATE', d: { id: '1', type: 2, data: { name: 'boom' } } });
  await tick();

  assert.equal(gateway.connected, true, 'still connected');
  assert.equal(socket.closed, null);
  gateway.stop();
});

test('answers an out-of-band heartbeat request', async () => {
  const socket = fakeSocket();
  const gateway = createGateway({ token: 't', onInteraction: () => {}, log: quiet, connect: () => socket });
  await gateway.start();

  socket.emit(HELLO);
  socket.emit({ op: 0, s: 7, t: 'TYPING_START', d: {} }); // advances the sequence
  socket.emit({ op: 1 });

  const heartbeat = socket.sent.find((p) => p.op === 1);
  assert.ok(heartbeat, 'sent a heartbeat');
  assert.equal(heartbeat.d, 7, 'with the latest sequence number');
  gateway.stop();
});

test('resumes rather than re-identifying after a resumable drop', async () => {
  const sockets = [];
  const gateway = createGateway({
    token: 't', onInteraction: () => {}, log: quiet,
    connect: () => { const s = fakeSocket(); sockets.push(s); return s; },
  });
  await gateway.start();

  sockets[0].emit(HELLO);
  sockets[0].emit(READY);
  sockets[0].close(4000, 'network blip');

  await tick(1200); // wait out the reconnect backoff
  assert.equal(sockets.length, 2, 'reconnected');

  sockets[1].emit(HELLO);
  const ops = sockets[1].opsSent();
  assert.ok(ops.includes(6), 'sent RESUME');
  assert.ok(!ops.includes(2), 'did not re-IDENTIFY');
  gateway.stop();
});

test('starts a fresh session when the old one cannot be resumed', async () => {
  const sockets = [];
  const gateway = createGateway({
    token: 't', onInteraction: () => {}, log: quiet,
    connect: () => { const s = fakeSocket(); sockets.push(s); return s; },
  });
  await gateway.start();

  sockets[0].emit(HELLO);
  sockets[0].emit(READY);
  // d:false means the session is gone for good.
  sockets[0].emit({ op: 9, d: false });

  await tick(1200);
  assert.equal(sockets.length, 2);
  sockets[1].emit(HELLO);
  assert.ok(sockets[1].opsSent().includes(2), 'IDENTIFY, not RESUME');
  gateway.stop();
});

test('gives up on a bad token instead of reconnecting forever', async () => {
  const sockets = [];
  const gateway = createGateway({
    token: 'wrong', onInteraction: () => {}, log: quiet,
    connect: () => { const s = fakeSocket(); sockets.push(s); return s; },
  });
  await gateway.start();

  sockets[0].emit(HELLO);
  sockets[0].close(4004, 'authentication failed');

  await tick(1500);
  assert.equal(sockets.length, 1, '4004 is not retried — the token will not fix itself');
  gateway.stop();
});

test('stop() prevents further reconnection', async () => {
  const sockets = [];
  const gateway = createGateway({
    token: 't', onInteraction: () => {}, log: quiet,
    connect: () => { const s = fakeSocket(); sockets.push(s); return s; },
  });
  await gateway.start();
  sockets[0].emit(HELLO);
  sockets[0].emit(READY);

  gateway.stop();
  await tick(1200);
  assert.equal(sockets.length, 1, 'did not reconnect after stop');
  assert.equal(gateway.connected, false);
});
