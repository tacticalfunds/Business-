import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseConversation, syntheticId } from '../src/transcript-import.js';

const NOW = new Date('2026-08-26T12:00:00.000Z');
const parse = (text) => parseConversation(text, { fallbackAuthor: 'Alice', now: NOW });

/* ── Copied out of the Discord client ──────────────────────────────────── */

const COPIED = `Alice — Today at 5:41 PM
hey are we still on for friday
Bob — Today at 5:42 PM
yeah works for me
should I bring anything
Alice — Today at 5:45 PM
just yourself`;

test('reads a conversation copied out of Discord', () => {
  const { messages, format } = parse(COPIED);
  assert.equal(format, 'copied from Discord');
  assert.equal(messages.length, 3);
  assert.deepEqual(messages.map((m) => m.author), ['Alice', 'Bob', 'Alice']);
  assert.equal(messages[0].content, 'hey are we still on for friday');
});

test('keeps a multi-line message together', () => {
  const { messages } = parse(COPIED);
  assert.equal(messages[1].content, 'yeah works for me\nshould I bring anything');
});

test('turns 12-hour clock times into real timestamps', () => {
  const { messages } = parse(COPIED);
  assert.equal(messages[0].sentAt, '2026-08-26T17:41:00.000Z');
  assert.equal(messages[2].sentAt, '2026-08-26T17:45:00.000Z');
});

test('anchors Today to the import date and flags it as inexact', () => {
  const { messages } = parse(COPIED);
  assert.equal(messages[0].exactDate, false);
});

test('reads Yesterday as the day before', () => {
  const { messages } = parse('Bob — Yesterday at 9:00 AM\nmorning');
  assert.equal(messages[0].sentAt, '2026-08-25T09:00:00.000Z');
});

test('reads an explicit date as exact', () => {
  const { messages } = parse('Bob — 03/04/2026 11:30 PM\nlate one');
  assert.equal(messages[0].sentAt, '2026-03-04T23:30:00.000Z');
  assert.equal(messages[0].exactDate, true);
});

test('handles midnight and noon correctly', () => {
  assert.equal(parse('A — 01/02/2026 12:00 AM\nx').messages[0].sentAt, '2026-01-02T00:00:00.000Z');
  assert.equal(parse('A — 01/02/2026 12:00 PM\nx').messages[0].sentAt, '2026-01-02T12:00:00.000Z');
});

test('drops a header with no message under it', () => {
  const { messages } = parse('Alice — Today at 5:41 PM\nBob — Today at 5:42 PM\nreal message');
  assert.equal(messages.length, 1);
  assert.equal(messages[0].author, 'Bob');
});

test('a display name containing a dash is still parsed', () => {
  const { messages } = parse('jean-luc — Today at 5:41 PM\nengage');
  assert.equal(messages[0].author, 'jean-luc');
});

/* ── Discord data package ──────────────────────────────────────────────── */

const PACKAGE =
  'ID,Timestamp,Contents,Attachments\r\n' +
  '1,2026-08-26T17:41:00+00:00,"hey, are we on for friday",\r\n' +
  '2,2026-08-26T17:45:00+00:00,"he said ""maybe""",\r\n' +
  '3,2026-08-26T17:46:00+00:00,,https://cdn.discordapp.com/a.png\r\n';

test('reads a Discord data package export', () => {
  const { messages, format, oneSided } = parse(PACKAGE);
  assert.equal(format, 'data package');
  assert.equal(oneSided, true);
  assert.equal(messages.length, 3);
});

test('attributes every data package row to the exporter', () => {
  const { messages } = parse(PACKAGE);
  assert.ok(messages.every((m) => m.author === 'Alice'));
});

test('preserves commas and quotes inside exported message text', () => {
  const { messages } = parse(PACKAGE);
  assert.equal(messages[0].content, 'hey, are we on for friday');
  assert.equal(messages[1].content, 'he said "maybe"');
});

test('keeps an attachment-only row and counts the attachment', () => {
  const { messages } = parse(PACKAGE);
  assert.equal(messages[2].content, '');
  assert.equal(messages[2].attachments, 1);
});

/* ── Round-tripping our own format ─────────────────────────────────────── */

const OURS = `Transcript: Launch chat
Owner: Alice
Started: 2026-08-26 17:00 UTC
Closed: still open
Messages: 2
────────────────────────────
[2026-08-26 17:41] Alice: hey are we still on
[2026-08-26 17:42] Bob: yeah
    and I'll bring the thing`;

test('reimports a transcript this app exported', () => {
  const { messages, format } = parse(OURS);
  assert.equal(format, 'transcript');
  assert.equal(messages.length, 2);
  assert.deepEqual(messages.map((m) => m.author), ['Alice', 'Bob']);
  assert.equal(messages[0].sentAt, '2026-08-26T17:41:00.000Z');
});

test('reattaches continuation lines on reimport', () => {
  const { messages } = parse(OURS);
  assert.equal(messages[1].content, "yeah\nand I'll bring the thing");
});

test('ignores the header block rather than reading it as messages', () => {
  const { messages } = parse(OURS);
  assert.ok(!messages.some((m) => m.author === 'Owner' || m.author === 'Started'));
});

/* ── Detection and edge cases ──────────────────────────────────────────── */

test('returns nothing for a file it cannot read', () => {
  assert.equal(parse('just some prose\nwith no structure at all').messages.length, 0);
});

test('survives an empty file', () => {
  assert.equal(parse('').messages.length, 0);
});

test('tolerates CRLF line endings and a byte order mark', () => {
  const { messages } = parse('﻿Alice — Today at 5:41 PM\r\nhello');
  assert.equal(messages.length, 1);
  assert.equal(messages[0].content, 'hello');
});

/* ── Stable ids ────────────────────────────────────────────────────────── */

test('the same message always gets the same id', () => {
  const [first] = parse(COPIED).messages;
  const [again] = parse(COPIED).messages;
  assert.equal(syntheticId(first), syntheticId(again));
});

test('different messages get different ids', () => {
  const [a, b] = parse(COPIED).messages;
  assert.notEqual(syntheticId(a), syntheticId(b));
});

test('the same words from different people get different ids', () => {
  const one = { sentAt: '2026-08-26T17:41:00.000Z', author: 'Alice', content: 'ok' };
  const two = { sentAt: '2026-08-26T17:41:00.000Z', author: 'Bob', content: 'ok' };
  assert.notEqual(syntheticId(one), syntheticId(two));
});

/* ── Output of scripts/copy-conversation.js ────────────────────────────── */

// Shaped exactly as the browser snippet writes it, with the display names
// from a real conversation — unusual unicode is the norm in Discord names,
// not the exception.
const SNIPPET_OUTPUT = `Transcript: Discord | @via ε˂ °Ω°˃ʒ.'.
Messages: 5
────────────────────────────────────────────────────────────

[2026-08-26 01:28] via ε˂ °Ω°˃ʒ.'.: AWW
    SO GLAD U DIDNT GET KIDNAPPED???
    THE HECK
[2026-08-26 01:28] Tactical: Yeah I jokingly told him the day before the meetup and he was lowk worried
[2026-08-26 01:29] via ε˂ °Ω°˃ʒ.'.: BAHAHHA
    WHAT THE HECK
    well im glad you're not kicnapped too..
[2026-08-26 01:31] Tactical: Yayy!!
    I'm alive and kicking
[2026-08-26 01:36] Tactical: [1 attachment]
`;

test('reads the file the browser snippet writes', () => {
  const { messages, format } = parse(SNIPPET_OUTPUT);
  assert.equal(format, 'transcript');
  assert.equal(messages.length, 5);
});

test('handles display names full of unicode', () => {
  const { messages } = parse(SNIPPET_OUTPUT);
  assert.equal(messages[0].author, "via ε˂ °Ω°˃ʒ.'.");
  assert.equal(messages[1].author, 'Tactical');
});

test('keeps snippet timestamps exact rather than guessing dates', () => {
  const { messages } = parse(SNIPPET_OUTPUT);
  assert.equal(messages[0].sentAt, '2026-08-26T01:28:00.000Z');
  assert.ok(messages.every((m) => m.exactDate));
});

test('reassembles multi-line messages from the snippet', () => {
  const { messages } = parse(SNIPPET_OUTPUT);
  assert.equal(messages[0].content, 'AWW\nSO GLAD U DIDNT GET KIDNAPPED???\nTHE HECK');
  assert.equal(messages[2].content, "BAHAHHA\nWHAT THE HECK\nwell im glad you're not kicnapped too..");
});

test('alternating speakers stay correctly attributed', () => {
  const { messages } = parse(SNIPPET_OUTPUT);
  assert.deepEqual(
    messages.map((m) => m.author),
    ["via ε˂ °Ω°˃ʒ.'.", 'Tactical', "via ε˂ °Ω°˃ʒ.'.", 'Tactical', 'Tactical']
  );
});

test('two overlapping snippet runs de-duplicate on import', () => {
  // Scrolling up and running it again re-captures messages already saved.
  const first = parse(SNIPPET_OUTPUT).messages;
  const second = parse(SNIPPET_OUTPUT).messages;
  const ids = new Set([...first, ...second].map(syntheticId));
  assert.equal(ids.size, first.length);
});
