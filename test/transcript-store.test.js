import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import process from 'node:process';
import { createPool, createStore } from '../src/store.js';

const DATABASE_URL = process.env.TEST_DATABASE_URL;
const options = DATABASE_URL ? {} : { skip: 'TEST_DATABASE_URL not set' };

let pool;
let store;

before(async () => {
  if (!DATABASE_URL) return;
  pool = createPool({ databaseUrl: DATABASE_URL, databaseSsl: false });
  store = createStore(pool);
  await store.migrate();
}, options);

beforeEach(async () => {
  if (!DATABASE_URL) return;
  await pool.query('TRUNCATE transcript_sessions CASCADE');
}, options);

after(async () => {
  if (pool) await pool.end();
}, options);

const ALICE = '7';
const BOB = '8';

const open = (ownerId = ALICE, title = 'Launch') =>
  store.openTranscript({ ownerId, owner: 'Alice', title });

const message = (sessionId, overrides = {}) =>
  store.addTranscriptMessage({
    sessionId,
    messageId: '900',
    channelId: '42',
    authorId: '11',
    author: 'Carol',
    content: 'ship it friday',
    attachments: 0,
    sentAt: '2026-08-26T17:41:00.000Z',
    ...overrides,
  });

test('opens a transcript and finds it again', options, async () => {
  const session = await open();
  assert.ok(session.id > 0);
  const found = await store.openTranscriptFor(ALICE);
  assert.equal(found.id, session.id);
  assert.equal(found.title, 'Launch');
});

test('refuses a second open transcript for the same person', options, async () => {
  await open();
  assert.equal(await open(), null);
});

test('two people can each have one open at the same time', options, async () => {
  assert.ok(await open(ALICE));
  assert.ok(await open(BOB));
});

test('closing frees the owner to open another', options, async () => {
  const first = await open();
  const closed = await store.closeTranscript(ALICE);
  assert.equal(closed.id, first.id);
  assert.ok(closed.ended_at);

  const second = await open();
  assert.ok(second);
  assert.notEqual(second.id, first.id);
});

test('closing with none open returns null', options, async () => {
  assert.equal(await store.closeTranscript(ALICE), null);
});

test('adds a message and counts it', options, async () => {
  const session = await open();
  assert.equal(await message(session.id), true);
  assert.equal(await store.transcriptMessageCount(session.id), 1);
});

test('adding the same message twice stores it once', options, async () => {
  const session = await open();
  assert.equal(await message(session.id), true);
  assert.equal(await message(session.id), false);
  assert.equal(await store.transcriptMessageCount(session.id), 1);
});

test('the same message can go in two different transcripts', options, async () => {
  const first = await open(ALICE);
  const second = await open(BOB);
  assert.equal(await message(first.id), true);
  assert.equal(await message(second.id), true);
});

test('returns messages in the order they were sent, not added', options, async () => {
  const session = await open();
  await message(session.id, { messageId: '901', content: 'second', sentAt: '2026-08-26T18:00:00Z' });
  await message(session.id, { messageId: '902', content: 'first', sentAt: '2026-08-26T16:00:00Z' });

  const rows = await store.transcriptMessages(session.id);
  assert.deepEqual(rows.map((r) => r.content), ['first', 'second']);
});

test('finds a transcript by id, scoped to its owner', options, async () => {
  const session = await open();
  assert.equal((await store.findTranscript(String(session.id), ALICE)).id, session.id);
  assert.equal(await store.findTranscript(String(session.id), BOB), null);
});

test('falls back to the open transcript when given no id', options, async () => {
  const session = await open();
  assert.equal((await store.findTranscript('', ALICE)).id, session.id);
});

test('falls back to the most recent when nothing is open', options, async () => {
  const first = await open();
  await store.closeTranscript(ALICE);
  const second = await open(ALICE, 'Later');
  await store.closeTranscript(ALICE);

  const found = await store.findTranscript('', ALICE);
  assert.equal(found.id, second.id);
  assert.notEqual(found.id, first.id);
});

test('prefers the open transcript over a more recent closed one', options, async () => {
  const openOne = await open(ALICE, 'Open');
  await pool.query(
    `INSERT INTO transcript_sessions (owner_id, owner, title, started_at, ended_at)
     VALUES ($1, 'Alice', 'Newer but closed', now() + interval '1 hour', now())`,
    [ALICE]
  );
  assert.equal((await store.findTranscript('', ALICE)).id, openOne.id);
});

test('lists only the owners transcripts, with counts', options, async () => {
  const mine = await open(ALICE, 'Mine');
  await message(mine.id);
  await open(BOB, 'Theirs');

  const rows = await store.recentTranscripts(ALICE);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].title, 'Mine');
  assert.equal(rows[0].message_count, 1);
});

test('counts an empty transcript as zero, not as missing', options, async () => {
  const session = await open();
  const rows = await store.recentTranscripts(ALICE);
  assert.equal(rows[0].message_count, 0);
  assert.equal(await store.transcriptMessageCount(session.id), 0);
});

test('forgetting deletes the transcript and cascades to its messages', options, async () => {
  const session = await open();
  await message(session.id);

  assert.equal(await store.forgetTranscript(session.id, ALICE), true);
  assert.equal(await store.openTranscriptFor(ALICE), null);

  const { rows } = await pool.query(
    'SELECT count(*)::int AS n FROM transcript_messages WHERE session_id = $1',
    [session.id]
  );
  assert.equal(rows[0].n, 0);
});

test('one person cannot delete anothers transcript', options, async () => {
  const session = await open(ALICE);
  assert.equal(await store.forgetTranscript(session.id, BOB), false);
  assert.ok(await store.openTranscriptFor(ALICE));
});

test('a transcript survives with no title', options, async () => {
  const session = await store.openTranscript({ ownerId: ALICE, owner: 'Alice' });
  assert.equal(session.title, null);
});
