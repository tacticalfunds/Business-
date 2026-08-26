/**
 * Turning collected Discord messages into a readable transcript.
 *
 * Everything here is pure: it takes a message out of an interaction, or rows
 * out of the store, and produces text. Keeping it separate from the command
 * handlers means the awkward parts — what counts as a usable message, how a
 * multi-line message is laid out — are one short testable list rather than
 * conditions buried in a handler.
 */

/** Roughly four characters per token; only used to refuse absurd inputs. */
const CHARS_PER_TOKEN = 4;

/**
 * Above this a transcript is too large to summarise in one request even on a
 * 1M-token model. We refuse and say so rather than silently dropping the
 * middle of someone's conversation.
 */
export const MAX_SUMMARY_CHARS = 600_000;

/**
 * Pulls the message a context menu command was invoked on out of the
 * interaction.
 *
 * Discord puts it in `resolved`, keyed by the id in `target_id`. This is the
 * only route by which message text reaches this app, and it exists precisely
 * because the person invoking the command chose that message.
 */
export function targetMessageOf(interaction) {
  const targetId = interaction.data?.target_id;
  if (!targetId) return null;
  return interaction.data?.resolved?.messages?.[targetId] || null;
}

/** Why a message cannot go in a transcript, or null when it can. */
export function rejectReason(message) {
  if (!message) {
    return 'Discord did not include that message in the interaction. Try again.';
  }
  const hasText = Boolean(message.content?.trim());
  const hasFiles = Boolean(message.attachments?.length);
  if (!hasText && !hasFiles) {
    // Content arrives with context menu commands regardless of the Message
    // Content Intent. Empty here means the message really is empty — an
    // embed-only post, a sticker, a link preview someone else generated.
    return 'That message has no text to record (an embed, sticker or link preview only).';
  }
  return null;
}

/** The parts of a resolved message a transcript actually keeps. */
export function capturedFields(message, interaction = {}) {
  return {
    messageId: message.id,
    channelId: message.channel_id || interaction.channel_id || null,
    guildId: interaction.guild_id || null,
    authorId: message.author?.id || null,
    author: message.author?.global_name || message.author?.username || 'unknown',
    content: (message.content || '').trim(),
    attachments: message.attachments?.length || 0,
    sentAt: message.timestamp || new Date().toISOString(),
  };
}

const pad = (n) => String(n).padStart(2, '0');

/** `2026-08-26 17:41` in UTC — short enough to read down a column. */
export function clockOf(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '????-??-?? ??:??';
  return (
    `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ` +
    `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}`
  );
}

function line(row) {
  const suffix = [];
  if (row.attachments > 0) {
    suffix.push(`[${row.attachments} attachment${row.attachments === 1 ? '' : 's'}]`);
  }

  // Newlines inside a message would otherwise look like new speakers. Indent
  // continuation lines so the speaker column stays unambiguous.
  const body = (row.content || '').split('\n').join('\n    ').trim();
  const parts = [body, ...suffix].filter(Boolean).join(' ');
  return `[${clockOf(row.sent_at)}] ${row.author || 'unknown'}: ${parts}`;
}

/** True when the messages did not all come from the same conversation. */
export function spansChannels(messages) {
  return new Set(messages.map((row) => row.channel_id)).size > 1;
}

/**
 * Renders a full transcript: a header naming it, then one line per message in
 * the order they were sent — not the order they were added, so tagging
 * messages out of order still reads as the conversation.
 */
export function formatTranscript(session, messages) {
  const header = [
    `Transcript: ${session.title || 'Untitled'}`,
    `Owner: ${session.owner || session.owner_id}`,
    `Started: ${clockOf(session.started_at)} UTC`,
    session.ended_at ? `Closed: ${clockOf(session.ended_at)} UTC` : 'Closed: still open',
    `Messages: ${messages.length}`,
  ];
  if (spansChannels(messages)) {
    header.push('Note: collected from more than one conversation.');
  }
  header.push('─'.repeat(60), '');

  if (!messages.length) {
    return `${header.join('\n')}Nothing has been added to this transcript yet.\n`;
  }
  return `${header.join('\n')}${messages.map(line).join('\n')}\n`;
}

/** Filename for a downloaded transcript. */
export function transcriptFilename(session) {
  const slug = (session.title || 'transcript')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40);
  return `${slug || 'transcript'}-${session.id}.txt`;
}

/** Everyone who spoke, in the order they first spoke. */
export function speakersOf(messages) {
  const seen = new Set();
  for (const row of messages) {
    if (row.author) seen.add(row.author);
  }
  return [...seen];
}

/** Rough token estimate, for deciding whether a summary request is sane. */
export function estimateTokens(text) {
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}
