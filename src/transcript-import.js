import { parseCsv } from './csv.js';

/**
 * Reading a conversation out of a file the owner already has.
 *
 * Discord hands an app one message at a time, and only when someone picks it.
 * But a person can always get their own conversation out in bulk by ordinary
 * means — drag-selecting it in the client and copying, or requesting their data
 * package — and importing that is just reading a file they already hold.
 *
 * Three shapes turn up, so all three are read:
 *
 *   1. Discord's client copy — `Alice — Today at 5:41 PM` then the message.
 *   2. Discord's data package — messages.csv, which carries no author because
 *      every row in it is yours.
 *   3. Our own transcript format, so an exported transcript reimports.
 */

/** `Alice — Today at 5:41 PM` / `Alice — 08/26/2026 5:41 PM` */
const CLIENT_HEADER = /^(.{1,80}?)\s+—\s+(Today|Yesterday|\d{1,2}\/\d{1,2}\/\d{2,4})(?:\s+at)?\s+(\d{1,2}:\d{2}\s*(?:AM|PM)?)$/i;

/** `[2026-08-26 17:41] Alice: hello` — what formatTranscript writes. */
const OURS = /^\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2})\]\s+([^:]{1,80}):\s?(.*)$/;

/** Header lines a transcript of ours starts with, which are not messages. */
const OUR_HEADER = /^(Transcript|Owner|Started|Closed|Messages|Note|─+)/;

/** Turns `5:41 PM` plus a date into an ISO timestamp. */
function timeOn(base, clock) {
  const match = /^(\d{1,2}):(\d{2})\s*(AM|PM)?$/i.exec(clock.trim());
  if (!match) return null;
  let hour = Number(match[1]);
  const minute = Number(match[2]);
  const meridiem = match[3]?.toUpperCase();
  if (meridiem === 'PM' && hour !== 12) hour += 12;
  if (meridiem === 'AM' && hour === 12) hour = 0;
  const date = new Date(base);
  date.setUTCHours(hour, minute, 0, 0);
  return date.toISOString();
}

/**
 * Resolves the date part of a client-copy header.
 *
 * "Today" and "Yesterday" are relative to whoever copied them, and the file
 * carries no clue which day that was. We anchor them to the import date and
 * say so in the reply rather than inventing a date and presenting it as fact.
 */
function dateFrom(token, now) {
  if (/^today$/i.test(token)) return { base: now, exact: false };
  if (/^yesterday$/i.test(token)) {
    return { base: new Date(now.getTime() - 86_400_000), exact: false };
  }
  const [month, day, year] = token.split('/').map(Number);
  const full = year < 100 ? 2000 + year : year;
  return { base: new Date(Date.UTC(full, month - 1, day)), exact: true };
}

/** Discord's data package: messages.csv, one file per conversation. */
function parseDataPackage(text, { fallbackAuthor }) {
  const rows = parseCsv(text);
  const messages = [];
  for (const row of rows) {
    const content = (row.Contents || '').trim();
    const attachments = (row.Attachments || '').trim();
    if (!content && !attachments) continue;
    messages.push({
      // The package contains only messages you sent, so there is no author
      // column to read — every row is the person who requested the export.
      author: fallbackAuthor,
      content,
      attachments: attachments ? attachments.split(/\s+/).filter(Boolean).length : 0,
      sentAt: new Date(row.Timestamp).toISOString(),
      exactDate: true,
    });
  }
  return { messages, format: 'data package', oneSided: true };
}

/** A transcript this app wrote. */
function parseOurs(lines) {
  const messages = [];
  for (const raw of lines) {
    const match = OURS.exec(raw);
    if (match) {
      messages.push({
        author: match[2].trim(),
        content: match[3].trim(),
        attachments: 0,
        sentAt: new Date(`${match[1].replace(' ', 'T')}:00Z`).toISOString(),
        exactDate: true,
      });
    } else if (messages.length && raw.startsWith('    ')) {
      // A continuation line of the message above.
      messages[messages.length - 1].content += `\n${raw.trim()}`;
    }
  }
  return { messages, format: 'transcript', oneSided: false };
}

/** What you get selecting messages in the Discord client and copying. */
function parseClientCopy(lines, now) {
  const messages = [];
  let current = null;

  const flush = () => {
    if (current && (current.content.trim() || current.attachments)) {
      current.content = current.content.trim();
      messages.push(current);
    }
    current = null;
  };

  for (const raw of lines) {
    const match = CLIENT_HEADER.exec(raw.trim());
    if (match) {
      flush();
      const { base, exact } = dateFrom(match[2], now);
      current = {
        author: match[1].trim(),
        content: '',
        attachments: 0,
        sentAt: timeOn(base, match[3]) || base.toISOString(),
        exactDate: exact,
      };
      continue;
    }
    if (current) current.content += `${current.content ? '\n' : ''}${raw}`;
  }
  flush();

  return { messages, format: 'copied from Discord', oneSided: false };
}

/**
 * Reads a conversation out of a file, detecting which of the three shapes it
 * is. Returns the messages plus what it decided, so the reply can say — a
 * silent wrong guess would produce a plausible transcript attributed to the
 * wrong people.
 */
export function parseConversation(text, { fallbackAuthor = 'you', now = new Date() } = {}) {
  const clean = text.replace(/^﻿/, '').replace(/\r\n/g, '\n');

  const firstLine = clean.slice(0, clean.indexOf('\n') + 1 || undefined);
  if (/(^|,)Contents(,|$)/.test(firstLine) && /(^|,)Timestamp(,|$)/.test(firstLine)) {
    return parseDataPackage(clean, { fallbackAuthor });
  }

  const lines = clean.split('\n').filter((line) => !OUR_HEADER.test(line.trim()));

  const ours = parseOurs(lines);
  const copied = parseClientCopy(lines, now);

  // Whichever recognised more of the file is the one it actually is.
  return ours.messages.length >= copied.messages.length && ours.messages.length ? ours : copied;
}

/**
 * A stable id for an imported message, so importing the same file twice adds
 * nothing the second time. Imported messages have no Discord id of their own.
 */
export function syntheticId(message) {
  const basis = `${message.sentAt}|${message.author}|${message.content}`;
  let hash = 0;
  for (let i = 0; i < basis.length; i++) {
    hash = (Math.imul(31, hash) + basis.charCodeAt(i)) | 0;
  }
  return `import:${(hash >>> 0).toString(36)}`;
}
