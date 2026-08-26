import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  targetMessageOf,
  rejectReason,
  capturedFields,
  formatTranscript,
  transcriptFilename,
  speakersOf,
  spansChannels,
  clockOf,
  estimateTokens,
} from '../src/transcripts.js';

const message = (overrides = {}) => ({
  id: '900',
  channel_id: '42',
  type: 0,
  content: 'hello there',
  timestamp: '2026-08-26T17:41:09.000Z',
  attachments: [],
  author: { id: '7', username: 'alice', global_name: 'Alice' },
  ...overrides,
});

const interaction = (msg) => ({
  channel_id: '42',
  data: { target_id: msg.id, resolved: { messages: { [msg.id]: msg } } },
});

test('pulls the targeted message out of a context menu interaction', () => {
  const msg = message();
  assert.deepEqual(targetMessageOf(interaction(msg)), msg);
});

test('returns null when the interaction targets nothing', () => {
  assert.equal(targetMessageOf({ data: {} }), null);
  assert.equal(targetMessageOf({ data: { target_id: '900', resolved: {} } }), null);
});

test('accepts a message with text', () => {
  assert.equal(rejectReason(message()), null);
});

test('accepts a message that is only an attachment', () => {
  assert.equal(rejectReason(message({ content: '', attachments: [{ id: '1' }] })), null);
});

test('rejects a message with neither text nor attachments', () => {
  assert.match(rejectReason(message({ content: '   ' })), /no text to record/);
});

test('rejects a missing message', () => {
  assert.match(rejectReason(null), /did not include that message/);
});

test('keeps only the fields a transcript needs', () => {
  assert.deepEqual(capturedFields(message(), { guild_id: '5' }), {
    messageId: '900',
    channelId: '42',
    guildId: '5',
    authorId: '7',
    author: 'Alice',
    content: 'hello there',
    attachments: 0,
    sentAt: '2026-08-26T17:41:09.000Z',
  });
});

test('falls back to the username when there is no display name', () => {
  const fields = capturedFields(message({ author: { id: '7', username: 'alice' } }));
  assert.equal(fields.author, 'alice');
});

test('falls back to the interaction channel when the message omits one', () => {
  const fields = capturedFields(message({ channel_id: undefined }), { channel_id: '99' });
  assert.equal(fields.channelId, '99');
});

const row = (overrides = {}) => ({
  author: 'Alice',
  channel_id: '42',
  content: 'hello there',
  attachments: 0,
  sent_at: '2026-08-26T17:41:00.000Z',
  ...overrides,
});

const session = { id: 3, title: 'Launch chat', owner: 'Alice', started_at: '2026-08-26T17:00:00.000Z' };

test('formats a transcript with a header and one line per message', () => {
  const text = formatTranscript(session, [
    row(),
    row({ author: 'Bob', content: 'hi', sent_at: '2026-08-26T17:42:00.000Z' }),
  ]);
  assert.match(text, /Transcript: Launch chat/);
  assert.match(text, /Messages: 2/);
  assert.match(text, /\[2026-08-26 17:41\] Alice: hello there/);
  assert.match(text, /\[2026-08-26 17:42\] Bob: hi/);
});

test('marks an open transcript as still open', () => {
  assert.match(formatTranscript(session, [row()]), /Closed: still open/);
});

test('indents continuation lines so the speaker column stays readable', () => {
  const text = formatTranscript(session, [row({ content: 'one\ntwo' })]);
  assert.match(text, /Alice: one\n {4}two/);
});

test('notes attachments on the line that carried them', () => {
  assert.match(formatTranscript(session, [row({ attachments: 2 })]), /\[2 attachments\]/);
  assert.match(formatTranscript(session, [row({ attachments: 1 })]), /\[1 attachment\]/);
});

test('says so plainly when a transcript is empty', () => {
  assert.match(formatTranscript(session, []), /Nothing has been added/);
});

test('warns when a transcript mixes conversations', () => {
  const messages = [row(), row({ channel_id: '77' })];
  assert.equal(spansChannels(messages), true);
  assert.match(formatTranscript(session, messages), /more than one conversation/);
});

test('does not warn when every message came from one conversation', () => {
  assert.equal(spansChannels([row(), row()]), false);
  assert.doesNotMatch(formatTranscript(session, [row(), row()]), /more than one conversation/);
});

test('lists speakers in the order they first spoke, without repeats', () => {
  const messages = [row(), row({ author: 'Bob' }), row(), row({ author: 'Cara' })];
  assert.deepEqual(speakersOf(messages), ['Alice', 'Bob', 'Cara']);
});

test('builds a filename from the title and id', () => {
  assert.equal(transcriptFilename(session), 'launch-chat-3.txt');
});

test('builds a usable filename when the title is missing or unusable', () => {
  assert.equal(transcriptFilename({ id: 9 }), 'transcript-9.txt');
  assert.equal(transcriptFilename({ id: 9, title: '!!!' }), 'transcript-9.txt');
});

test('renders an unparseable timestamp without crashing', () => {
  assert.equal(clockOf('not a date'), '????-??-?? ??:??');
});

test('estimates tokens from length', () => {
  assert.equal(estimateTokens('x'.repeat(400)), 100);
});
