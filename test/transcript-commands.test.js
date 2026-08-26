import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { TRANSCRIPT_COMMANDS, ADD_TO_TRANSCRIPT } from '../src/transcript-commands.js';
import { EPHEMERAL } from '../src/interactions.js';

/**
 * An in-memory stand-in for the transcript half of the store, with the same
 * contracts the Postgres one has: one open transcript per owner, adding a
 * message twice is a no-op, and lookups are scoped to the owner.
 */
function fakeStore() {
  const sessions = [];
  const messages = [];
  let nextId = 1;

  return {
    sessions,
    messages,

    async openTranscript({ ownerId, owner, title }) {
      if (sessions.some((s) => s.owner_id === ownerId && !s.ended_at)) return null;
      const session = {
        id: nextId++, owner_id: ownerId, owner, title: title || null,
        started_at: '2026-08-26T17:00:00.000Z', ended_at: null,
      };
      sessions.push(session);
      return session;
    },
    async openTranscriptFor(ownerId) {
      return sessions.find((s) => s.owner_id === ownerId && !s.ended_at) || null;
    },
    async addTranscriptMessage({ sessionId, messageId, ...rest }) {
      if (messages.some((m) => m.session_id === sessionId && m.message_id === messageId)) {
        return false;
      }
      messages.push({ session_id: sessionId, message_id: messageId, ...rest });
      return true;
    },
    async closeTranscript(ownerId) {
      const session = sessions.find((s) => s.owner_id === ownerId && !s.ended_at);
      if (!session) return null;
      session.ended_at = '2026-08-26T18:00:00.000Z';
      return session;
    },
    async findTranscript(query, ownerId) {
      const mine = sessions.filter((s) => s.owner_id === ownerId);
      const trimmed = String(query || '').trim().replace(/^#/, '');
      if (/^\d+$/.test(trimmed)) return mine.find((s) => s.id === Number(trimmed)) || null;
      return mine.find((s) => !s.ended_at) || mine[mine.length - 1] || null;
    },
    async transcriptMessages(sessionId) {
      return messages
        .filter((m) => m.session_id === sessionId)
        .map((m) => ({
          author: m.author, channel_id: m.channelId, content: m.content,
          attachments: m.attachments, sent_at: m.sentAt,
        }))
        .sort((a, b) => new Date(a.sent_at) - new Date(b.sent_at));
    },
    async transcriptMessageCount(sessionId) {
      return messages.filter((m) => m.session_id === sessionId).length;
    },
    async recentTranscripts(ownerId) {
      return sessions
        .filter((s) => s.owner_id === ownerId)
        .map((s) => ({
          ...s,
          message_count: messages.filter((m) => m.session_id === s.id).length,
        }));
    },
    async forgetTranscript(sessionId, ownerId) {
      const index = sessions.findIndex((s) => s.id === sessionId && s.owner_id === ownerId);
      if (index === -1) return false;
      sessions.splice(index, 1);
      for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i].session_id === sessionId) messages.splice(i, 1);
      }
      return true;
    },
  };
}

const config = { transcriptMaxMessages: 5000, claudeModel: 'claude-opus-5' };
const alice = { id: '7', name: 'Alice' };
const bob = { id: '8', name: 'Bob' };

const message = (overrides = {}) => ({
  id: '900',
  channel_id: '42',
  type: 0,
  content: 'ship it friday',
  timestamp: '2026-08-26T17:41:00.000Z',
  attachments: [],
  author: { id: '11', username: 'carol', global_name: 'Carol' },
  ...overrides,
});

const menuInteraction = (msg) => ({
  channel_id: '42',
  data: { target_id: msg.id, resolved: { messages: { [msg.id]: msg } } },
});

const run = (name, args) => TRANSCRIPT_COMMANDS[name]({ config, ...args });
const textOf = (reply) => JSON.stringify(reply.embeds);

let store;
beforeEach(() => {
  store = fakeStore();
});

/* ── Add to transcript ─────────────────────────────────────────────────── */

test('adding a message opens a transcript when there is none', async () => {
  const reply = await run(ADD_TO_TRANSCRIPT, {
    store, invoker: alice, interaction: menuInteraction(message()),
  });

  assert.equal(store.sessions.length, 1);
  assert.equal(store.messages.length, 1);
  assert.match(textOf(reply), /Started a new transcript/);
  assert.equal(reply.flags, EPHEMERAL);
});

test('adding a message reuses the transcript already open', async () => {
  await run('start_transcript', { store, invoker: alice, options: { title: 'Launch' } });
  const reply = await run(ADD_TO_TRANSCRIPT, {
    store, invoker: alice, interaction: menuInteraction(message()),
  });

  assert.equal(store.sessions.length, 1);
  assert.match(textOf(reply), /Launch/);
  assert.doesNotMatch(textOf(reply), /Started a new transcript/);
});

test('records who wrote the message, not who tagged it', async () => {
  await run(ADD_TO_TRANSCRIPT, { store, invoker: alice, interaction: menuInteraction(message()) });
  assert.equal(store.messages[0].author, 'Carol');
  assert.equal(store.messages[0].authorId, '11');
});

test('adding the same message twice does not duplicate it', async () => {
  const interaction = menuInteraction(message());
  await run(ADD_TO_TRANSCRIPT, { store, invoker: alice, interaction });
  const reply = await run(ADD_TO_TRANSCRIPT, { store, invoker: alice, interaction });

  assert.equal(store.messages.length, 1);
  assert.match(textOf(reply), /already in this transcript/);
});

test('refuses a message with nothing in it', async () => {
  const reply = await run(ADD_TO_TRANSCRIPT, {
    store, invoker: alice, interaction: menuInteraction(message({ content: '' })),
  });
  assert.equal(store.messages.length, 0);
  assert.match(textOf(reply), /no text to record/);
});

test('refuses to add past the message limit', async () => {
  const small = { ...config, transcriptMaxMessages: 1 };
  await TRANSCRIPT_COMMANDS[ADD_TO_TRANSCRIPT]({
    config: small, store, invoker: alice, interaction: menuInteraction(message()),
  });
  const reply = await TRANSCRIPT_COMMANDS[ADD_TO_TRANSCRIPT]({
    config: small, store, invoker: alice, interaction: menuInteraction(message({ id: '901' })),
  });

  assert.equal(store.messages.length, 1);
  assert.match(textOf(reply), /full at 1 messages/);
});

/* ── Lifecycle ─────────────────────────────────────────────────────────── */

test('refuses to open a second transcript while one is open', async () => {
  await run('start_transcript', { store, invoker: alice, options: {} });
  const reply = await run('start_transcript', { store, invoker: alice, options: {} });

  assert.equal(store.sessions.length, 1);
  assert.match(textOf(reply), /already have one open/);
});

test('closing reports the message count', async () => {
  await run('start_transcript', { store, invoker: alice, options: { title: 'Launch' } });
  await run(ADD_TO_TRANSCRIPT, { store, invoker: alice, interaction: menuInteraction(message()) });
  const reply = await run('end_transcript', { store, invoker: alice });

  assert.match(textOf(reply), /holds 1 message/);
  assert.ok(store.sessions[0].ended_at);
});

test('closing with nothing open says so', async () => {
  assert.match(textOf(await run('end_transcript', { store, invoker: alice })), /no open transcript/);
});

test('a closed transcript frees the owner to start another', async () => {
  await run('start_transcript', { store, invoker: alice, options: {} });
  await run('end_transcript', { store, invoker: alice });
  await run('start_transcript', { store, invoker: alice, options: {} });
  assert.equal(store.sessions.length, 2);
});

/* ── Reading back ──────────────────────────────────────────────────────── */

test('downloads a transcript as an attached text file', async () => {
  await run('start_transcript', { store, invoker: alice, options: { title: 'Launch' } });
  await run(ADD_TO_TRANSCRIPT, { store, invoker: alice, interaction: menuInteraction(message()) });

  const result = await run('transcript', { store, invoker: alice, options: {} });
  assert.equal(result.file.filename, 'launch-1.txt');
  assert.match(result.file.content, /Carol: ship it friday/);
  assert.match(textOf(result.message), /Carol/);
});

test('orders messages by when they were sent, not when they were added', async () => {
  const late = message({ id: '901', content: 'second', timestamp: '2026-08-26T18:00:00.000Z' });
  const early = message({ id: '902', content: 'first', timestamp: '2026-08-26T16:00:00.000Z' });
  await run(ADD_TO_TRANSCRIPT, { store, invoker: alice, interaction: menuInteraction(late) });
  await run(ADD_TO_TRANSCRIPT, { store, invoker: alice, interaction: menuInteraction(early) });

  const { file } = await run('transcript', { store, invoker: alice, options: {} });
  assert.ok(file.content.indexOf('first') < file.content.indexOf('second'));
});

test('says a transcript is empty rather than sending an empty file', async () => {
  await run('start_transcript', { store, invoker: alice, options: {} });
  const reply = await run('transcript', { store, invoker: alice, options: {} });
  assert.equal(reply.file, undefined);
  assert.match(textOf(reply), /is empty/);
});

test('lists your transcripts with counts and state', async () => {
  await run('start_transcript', { store, invoker: alice, options: { title: 'Launch' } });
  await run(ADD_TO_TRANSCRIPT, { store, invoker: alice, interaction: menuInteraction(message()) });
  const reply = await run('transcripts', { store, invoker: alice });

  assert.match(textOf(reply), /Launch/);
  assert.match(textOf(reply), /1 message/);
});

/* ── Privacy ───────────────────────────────────────────────────────────── */

test('one person cannot read another persons transcript', async () => {
  await run('start_transcript', { store, invoker: alice, options: { title: 'Private' } });
  await run(ADD_TO_TRANSCRIPT, { store, invoker: alice, interaction: menuInteraction(message()) });

  const reply = await run('transcript', { store, invoker: bob, options: { transcript: '1' } });
  assert.equal(reply.file, undefined);
  assert.match(textOf(reply), /No transcript of yours/);
});

test('one person cannot delete another persons transcript', async () => {
  await run('start_transcript', { store, invoker: alice, options: {} });
  const reply = await run('forget_transcript', {
    store, invoker: bob, options: { transcript: '1' },
  });

  assert.equal(store.sessions.length, 1);
  assert.match(textOf(reply), /No transcript of yours/);
});

test('listing shows only your own transcripts', async () => {
  await run('start_transcript', { store, invoker: alice, options: { title: 'Alices' } });
  await run('start_transcript', { store, invoker: bob, options: { title: 'Bobs' } });

  const reply = await run('transcripts', { store, invoker: bob });
  assert.match(textOf(reply), /Bobs/);
  assert.doesNotMatch(textOf(reply), /Alices/);
});

test('every transcript reply is private to whoever ran it', async () => {
  await run('start_transcript', { store, invoker: alice, options: {} });
  await run(ADD_TO_TRANSCRIPT, { store, invoker: alice, interaction: menuInteraction(message()) });

  for (const name of ['start_transcript', 'end_transcript', 'transcripts', 'transcript']) {
    const result = await run(name, { store, invoker: alice, options: {} });
    const reply = result.message || result;
    assert.equal(reply.flags, EPHEMERAL, `${name} should answer privately`);
  }
});

/* ── Deleting ──────────────────────────────────────────────────────────── */

test('forgetting a transcript removes it and its messages', async () => {
  await run('start_transcript', { store, invoker: alice, options: {} });
  await run(ADD_TO_TRANSCRIPT, { store, invoker: alice, interaction: menuInteraction(message()) });

  const reply = await run('forget_transcript', {
    store, invoker: alice, options: { transcript: '1' },
  });

  assert.equal(store.sessions.length, 0);
  assert.equal(store.messages.length, 0);
  assert.match(textOf(reply), /Deleted/);
});

test('forgetting demands an explicit id rather than guessing', async () => {
  await run('start_transcript', { store, invoker: alice, options: {} });
  const reply = await run('forget_transcript', { store, invoker: alice, options: {} });

  assert.equal(store.sessions.length, 1);
  assert.match(textOf(reply), /Which transcript/);
});

/* ── Importing a file ──────────────────────────────────────────────────── */

const COPIED = `Alice — Today at 5:41 PM
hey are we still on for friday
Bob — Today at 5:42 PM
yeah works for me`;

/** Stands in for the Discord CDN the attachment is fetched from. */
function withDownload(body, { status = 200, size = body.length } = {}) {
  const original = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: status === 200,
    status,
    async text() {
      return body;
    },
  });
  return {
    interaction: {
      channel_id: '42',
      data: { resolved: { attachments: { a1: { url: 'https://cdn.test/a.txt', size } } } },
    },
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

test('imports a conversation copied out of Discord', async () => {
  const { interaction, restore } = withDownload(COPIED);
  try {
    const reply = await run('import_transcript', {
      store, invoker: alice, options: { title: 'Friday' }, interaction,
    });
    assert.match(textOf(reply), /Read \*\*2\*\* messages/);
    assert.match(textOf(reply), /copied from Discord/);
    assert.equal(store.messages.length, 2);
    assert.deepEqual(store.messages.map((m) => m.author), ['Alice', 'Bob']);
  } finally {
    restore();
  }
});

test('importing the same file twice adds nothing the second time', async () => {
  const { interaction, restore } = withDownload(COPIED);
  try {
    await run('import_transcript', { store, invoker: alice, options: {}, interaction });
    const reply = await run('import_transcript', { store, invoker: alice, options: {}, interaction });
    assert.equal(store.messages.length, 2);
    assert.match(textOf(reply), /already in it and were skipped/);
  } finally {
    restore();
  }
});

test('imported messages land in the transcript already open', async () => {
  const { interaction, restore } = withDownload(COPIED);
  try {
    await run('start_transcript', { store, invoker: alice, options: { title: 'Existing' } });
    await run('import_transcript', { store, invoker: alice, options: {}, interaction });
    assert.equal(store.sessions.length, 1);
    assert.equal(store.sessions[0].title, 'Existing');
  } finally {
    restore();
  }
});

test('warns that a data package is one-sided', async () => {
  const csv =
    'ID,Timestamp,Contents,Attachments\n1,2026-08-26T17:41:00+00:00,"hi",\n';
  const { interaction, restore } = withDownload(csv);
  try {
    const reply = await run('import_transcript', { store, invoker: alice, options: {}, interaction });
    assert.match(textOf(reply), /only messages \*\*you\*\* sent/);
    assert.match(textOf(reply), /friend can export theirs/);
  } finally {
    restore();
  }
});

test('warns when dates had to be guessed', async () => {
  const { interaction, restore } = withDownload(COPIED);
  try {
    const reply = await run('import_transcript', { store, invoker: alice, options: {}, interaction });
    assert.match(textOf(reply), /anchored to today/);
  } finally {
    restore();
  }
});

test('says so when the file is not a conversation', async () => {
  const { interaction, restore } = withDownload('some unrelated prose');
  try {
    const reply = await run('import_transcript', { store, invoker: alice, options: {}, interaction });
    assert.equal(store.messages.length, 0);
    assert.match(textOf(reply), /Nothing in that file looked like a conversation/);
  } finally {
    restore();
  }
});

test('refuses an oversized file without downloading it', async () => {
  const { interaction, restore } = withDownload(COPIED, { size: 99 * 1024 * 1024 });
  try {
    const reply = await run('import_transcript', { store, invoker: alice, options: {}, interaction });
    assert.match(textOf(reply), /File too large/);
  } finally {
    restore();
  }
});

test('reports a failed download instead of throwing', async () => {
  const { interaction, restore } = withDownload('', { status: 404 });
  try {
    const reply = await run('import_transcript', { store, invoker: alice, options: {}, interaction });
    assert.match(textOf(reply), /Could not read that file/);
  } finally {
    restore();
  }
});

test('asks for a file when none is attached', async () => {
  const reply = await run('import_transcript', {
    store, invoker: alice, options: {}, interaction: { data: {} },
  });
  assert.match(textOf(reply), /Attach the file/);
});

test('an imported conversation reads back in send order', async () => {
  const { interaction, restore } = withDownload(COPIED);
  try {
    await run('import_transcript', { store, invoker: alice, options: {}, interaction });
    const { file } = await run('transcript', { store, invoker: alice, options: {} });
    assert.ok(file.content.indexOf('still on for friday') < file.content.indexOf('works for me'));
  } finally {
    restore();
  }
});

/* ── Summaries ─────────────────────────────────────────────────────────── */

const summary = {
  headline: 'Friday launch agreed',
  summary: 'Carol proposed shipping on Friday and nobody objected.',
  key_points: ['Ship date discussed'],
  decisions: ['Ship on Friday'],
  action_items: [{ owner: 'Carol', task: 'Cut the release' }],
  open_questions: [],
};

test('summarising renders what Claude returned', async () => {
  await run('start_transcript', { store, invoker: alice, options: { title: 'Launch' } });
  await run(ADD_TO_TRANSCRIPT, { store, invoker: alice, interaction: menuInteraction(message()) });

  let seen;
  const summarizer = {
    async summarize(text, context) {
      seen = { text, context };
      return summary;
    },
  };
  const reply = await run('summarize', { store, invoker: alice, options: {}, summarizer });

  assert.match(seen.text, /Carol: ship it friday/);
  assert.deepEqual(seen.context.speakers, ['Carol']);
  assert.equal(reply.embeds[0].title, 'Friday launch agreed');
  assert.match(textOf(reply), /Ship on Friday/);
  assert.match(textOf(reply), /Carol.*Cut the release/);
  assert.equal(reply.flags, EPHEMERAL);
});

test('omits sections Claude left empty', async () => {
  await run(ADD_TO_TRANSCRIPT, { store, invoker: alice, interaction: menuInteraction(message()) });
  const summarizer = { async summarize() { return summary; } };
  const reply = await run('summarize', { store, invoker: alice, options: {}, summarizer });

  const names = reply.embeds[0].fields.map((f) => f.name);
  assert.ok(!names.includes('Open questions'));
  assert.ok(names.includes('Decided'));
});

test('explains how to fix a missing API key instead of failing', async () => {
  const reply = await run('summarize', { store, invoker: alice, options: {}, summarizer: null });
  assert.match(textOf(reply), /ANTHROPIC_API_KEY/);
});

test('refuses to summarise an empty transcript', async () => {
  await run('start_transcript', { store, invoker: alice, options: {} });
  const summarizer = { async summarize() { throw new Error('should not be called'); } };
  const reply = await run('summarize', { store, invoker: alice, options: {}, summarizer });
  assert.match(textOf(reply), /nothing in that transcript/);
});
