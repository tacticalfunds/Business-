import { EPHEMERAL } from './interactions.js';
import { parseConversation, syntheticId } from './transcript-import.js';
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
  MAX_SUMMARY_CHARS,
} from './transcripts.js';

/**
 * Transcript commands.
 *
 * These are the user-installed half of the app: they run wherever the person
 * who installed them is, DMs included, and they answer only to them. Messages
 * reach a transcript one way only — the context menu command below, invoked on
 * a message somebody deliberately picked.
 */

/** Display name of the message context menu command, and its key here. */
export const ADD_TO_TRANSCRIPT = 'Add to transcript';

const COLORS = { info: 0x5c6ac4, good: 0x008060, warn: 0xb98900, bad: 0xd72c0d };

function reply(description, { title, color = COLORS.info, fields = [] } = {}) {
  return {
    embeds: [{ title, color, description, fields: fields.slice(0, 25) }],
    allowed_mentions: { parse: [] },
    flags: EPHEMERAL,
  };
}

/** `Add to transcript` — the message context menu command. */
export async function addToTranscript({ store, config, invoker, interaction }) {
  const message = targetMessageOf(interaction);
  const problem = rejectReason(message);
  if (problem) return reply(problem, { title: 'Not added', color: COLORS.warn });

  // Opening one on first use means the common case is right-click, done —
  // no setup step before the thing you actually wanted to do.
  let session = await store.openTranscriptFor(invoker.id);
  let opened = false;
  if (!session) {
    session = await store.openTranscript({ ownerId: invoker.id, owner: invoker.name });
    opened = true;
  }

  const count = await store.transcriptMessageCount(session.id);
  if (count >= config.transcriptMaxMessages) {
    return reply(
      `This transcript is full at ${config.transcriptMaxMessages} messages. ` +
        'Run `/end_transcript` and start a new one.',
      { title: 'Transcript full', color: COLORS.warn }
    );
  }

  const added = await store.addTranscriptMessage({
    sessionId: session.id,
    ...capturedFields(message, interaction),
  });

  if (!added) {
    return reply('That message is already in this transcript.', {
      title: 'Already added',
      color: COLORS.info,
    });
  }

  const total = count + 1;
  const author = message.author?.global_name || message.author?.username || 'unknown';
  return reply(
    `Added a message from **${author}** to *${session.title || 'your open transcript'}*.\n` +
      `It now holds **${total}** message${total === 1 ? '' : 's'}.` +
      (opened ? '\n\nStarted a new transcript for you — `/end_transcript` closes it.' : ''),
    { title: 'Added to transcript', color: COLORS.good }
  );
}

/** /start_transcript [title] — open a fresh transcript. */
export async function startTranscript({ store, options, invoker }) {
  const existing = await store.openTranscriptFor(invoker.id);
  if (existing) {
    const count = await store.transcriptMessageCount(existing.id);
    return reply(
      `You already have one open: *${existing.title || 'Untitled'}* (#${existing.id}), ` +
        `${count} message${count === 1 ? '' : 's'}.\n` +
        'Close it with `/end_transcript` before starting another.',
      { title: 'Already recording', color: COLORS.warn }
    );
  }

  const session = await store.openTranscript({
    ownerId: invoker.id,
    owner: invoker.name,
    title: options.title,
  });

  return reply(
    `Right-click any message → **Apps → ${ADD_TO_TRANSCRIPT}** to add it.\n` +
      'Discord only lets an app see a message when you pick it that way, so ' +
      'messages go in one at a time — they still come out in the order they were sent.',
    { title: `Transcript #${session.id} open: ${session.title || 'Untitled'}`, color: COLORS.good }
  );
}

/** /end_transcript — close the open transcript. */
export async function endTranscript({ store, invoker }) {
  const session = await store.closeTranscript(invoker.id);
  if (!session) {
    return reply('You have no open transcript.', { title: 'Nothing to close', color: COLORS.warn });
  }
  const count = await store.transcriptMessageCount(session.id);
  return reply(
    `*${session.title || 'Untitled'}* holds ${count} message${count === 1 ? '' : 's'}.\n` +
      `\`/transcript ${session.id}\` downloads it, \`/summarize ${session.id}\` summarises it.`,
    { title: `Transcript #${session.id} closed`, color: COLORS.good }
  );
}

/** Looks up a transcript and its messages, or returns an error reply. */
async function load(store, query, invoker) {
  const session = await store.findTranscript(query, invoker.id);
  if (!session) {
    return {
      error: reply(
        query
          ? `No transcript of yours with id \`${query}\`. \`/transcripts\` lists them.`
          : 'You have no transcripts yet. `/start_transcript` opens one.',
        { title: 'Not found', color: COLORS.warn }
      ),
    };
  }
  return { session, messages: await store.transcriptMessages(session.id) };
}

/** /transcript [id] — download a transcript as a text file. */
export async function transcript({ store, options, invoker }) {
  const { error, session, messages } = await load(store, options.transcript, invoker);
  if (error) return error;

  if (!messages.length) {
    return reply(
      `*${session.title || 'Untitled'}* is empty. Right-click a message → ` +
        `**Apps → ${ADD_TO_TRANSCRIPT}** to add one.`,
      { title: `Transcript #${session.id} is empty`, color: COLORS.warn }
    );
  }

  const text = formatTranscript(session, messages);
  const speakers = speakersOf(messages);

  return {
    message: reply(
      `${messages.length} message${messages.length === 1 ? '' : 's'} from ` +
        `${speakers.length} ${speakers.length === 1 ? 'person' : 'people'}: ` +
        `${speakers.join(', ')}.`,
      { title: `Transcript #${session.id}: ${session.title || 'Untitled'}`, color: COLORS.good }
    ),
    file: {
      filename: transcriptFilename(session),
      contentType: 'text/plain; charset=utf-8',
      content: text,
    },
  };
}

/** /transcripts — list your transcripts. */
export async function transcripts({ store, invoker }) {
  const rows = await store.recentTranscripts(invoker.id, 10);
  if (!rows.length) {
    return reply('You have no transcripts yet. `/start_transcript` opens one.', {
      title: 'No transcripts',
      color: COLORS.info,
    });
  }

  const lines = rows.map((row) => {
    const state = row.ended_at ? 'closed' : '**open**';
    return (
      `\`#${row.id}\` ${row.title || 'Untitled'} — ${row.message_count} message` +
      `${row.message_count === 1 ? '' : 's'}, ${state}, started ${clockOf(row.started_at)} UTC`
    );
  });

  return reply(lines.join('\n'), { title: 'Your transcripts', color: COLORS.info });
}

/** /forget_transcript <id> — delete a transcript and everything in it. */
export async function forgetTranscript({ store, options, invoker }) {
  // Deliberately no "most recent" fallback here. Every other command can
  // guess what you meant; a delete has to be told.
  const id = String(options.transcript || '').trim().replace(/^#/, '');
  if (!/^\d+$/.test(id)) {
    return reply('Give the transcript id to delete, as a number — `/transcripts` lists them.', {
      title: 'Which transcript?',
      color: COLORS.warn,
    });
  }

  const target = await store.findTranscript(id, invoker.id);
  if (!target) {
    return reply(`No transcript of yours with id \`${id}\`.`, {
      title: 'Not found',
      color: COLORS.warn,
    });
  }

  const count = await store.transcriptMessageCount(target.id);
  await store.forgetTranscript(target.id, invoker.id);

  return reply(
    `Deleted *${target.title || 'Untitled'}* and the ${count} message` +
      `${count === 1 ? '' : 's'} in it. This cannot be undone.`,
    { title: `Transcript #${target.id} forgotten`, color: COLORS.good }
  );
}

/** /summarize [id] — hand a transcript to Claude. */
export async function summarize({ store, config, options, invoker, summarizer }) {
  if (!summarizer) {
    return reply(
      'Summaries need an Anthropic API key. Set `ANTHROPIC_API_KEY` and restart.\n' +
        '`/transcript` still downloads the full text without one.',
      { title: 'Claude is not configured', color: COLORS.warn }
    );
  }

  const { error, session, messages } = await load(store, options.transcript, invoker);
  if (error) return error;

  if (!messages.length) {
    return reply('There is nothing in that transcript to summarise.', {
      title: 'Empty transcript',
      color: COLORS.warn,
    });
  }

  const text = formatTranscript(session, messages);
  if (text.length > MAX_SUMMARY_CHARS) {
    // Truncating would summarise half a conversation and say nothing about it.
    return reply(
      `That transcript is about ${estimateTokens(text).toLocaleString()} tokens, ` +
        'too large to summarise in one request. Split it across two transcripts ' +
        'and summarise each.',
      { title: 'Too large to summarise', color: COLORS.warn }
    );
  }

  const result = await summarizer.summarize(text, {
    title: session.title,
    speakers: speakersOf(messages),
  });

  const fields = [];
  const list = (items) => items.map((item) => `• ${item}`).join('\n').slice(0, 1024);

  if (result.key_points?.length) {
    fields.push({ name: 'Key points', value: list(result.key_points), inline: false });
  }
  if (result.decisions?.length) {
    fields.push({ name: 'Decided', value: list(result.decisions), inline: false });
  }
  if (result.action_items?.length) {
    fields.push({
      name: 'Action items',
      value: list(result.action_items.map((item) => `**${item.owner}** — ${item.task}`)),
      inline: false,
    });
  }
  if (result.open_questions?.length) {
    fields.push({ name: 'Open questions', value: list(result.open_questions), inline: false });
  }

  return {
    embeds: [
      {
        title: result.headline?.slice(0, 256) || `Transcript #${session.id}`,
        description: result.summary?.slice(0, 4096),
        color: COLORS.good,
        fields: fields.slice(0, 25),
        footer: {
          text:
            `${messages.length} messages · ${spansChannels(messages) ? 'multiple conversations · ' : ''}` +
            `summarised by ${config.claudeModel}`,
        },
      },
    ],
    allowed_mentions: { parse: [] },
    flags: EPHEMERAL,
  };
}

/** Biggest file we will pull down and parse. */
const MAX_IMPORT_BYTES = 5 * 1024 * 1024;

/** /import_transcript <file> [title] — read a whole conversation from a file. */
export async function importTranscript({ store, config, options, invoker, interaction }) {
  const attachment = Object.values(interaction.data?.resolved?.attachments || {})[0];
  if (!attachment?.url) {
    return reply('Attach the file to import.', { title: 'No file', color: COLORS.warn });
  }
  if (attachment.size > MAX_IMPORT_BYTES) {
    return reply(
      `That file is ${(attachment.size / 1024 / 1024).toFixed(1)} MB. The limit is 5 MB — ` +
        'split it and import each part.',
      { title: 'File too large', color: COLORS.warn }
    );
  }

  let text;
  try {
    const response = await fetch(attachment.url);
    if (!response.ok) throw new Error(`Discord returned ${response.status}`);
    text = await response.text();
  } catch (error) {
    return reply(`Could not read that file: ${error.message}`, {
      title: 'Download failed',
      color: COLORS.bad,
    });
  }

  const { messages, format, oneSided } = parseConversation(text, { fallbackAuthor: invoker.name });

  if (!messages.length) {
    return reply(
      'Nothing in that file looked like a conversation. It reads three shapes:\n' +
        '• messages selected in Discord and copied\n' +
        '• `messages.csv` from your Discord data package\n' +
        '• a transcript this app exported',
      { title: 'Could not read it', color: COLORS.warn }
    );
  }

  let session = await store.openTranscriptFor(invoker.id);
  if (!session) {
    session = await store.openTranscript({
      ownerId: invoker.id,
      owner: invoker.name,
      title: options.title,
    });
  }

  const already = await store.transcriptMessageCount(session.id);
  const room = config.transcriptMaxMessages - already;
  if (room <= 0) {
    return reply(
      `This transcript is full at ${config.transcriptMaxMessages} messages. ` +
        'Run `/end_transcript` and start a new one.',
      { title: 'Transcript full', color: COLORS.warn }
    );
  }

  let added = 0;
  let duplicates = 0;
  for (const message of messages.slice(0, room)) {
    const stored = await store.addTranscriptMessage({
      sessionId: session.id,
      messageId: syntheticId(message),
      channelId: interaction.channel_id || null,
      author: message.author,
      content: message.content,
      attachments: message.attachments,
      sentAt: message.sentAt,
    });
    if (stored) added += 1;
    else duplicates += 1;
  }

  // Say what was assumed. A transcript that quietly attributes half a
  // conversation to the wrong person, or dates it to the wrong day, is worse
  // than one that failed loudly.
  const notes = [];
  if (duplicates) notes.push(`${duplicates} were already in it and were skipped.`);
  if (messages.length > room) {
    notes.push(`Stopped at the ${config.transcriptMaxMessages}-message limit.`);
  }
  if (oneSided) {
    notes.push(
      `A data package holds only messages **you** sent, so every line is attributed to ` +
        `${invoker.name}. Your friend can export theirs and import it here too — ` +
        'the two halves interleave by timestamp into the full conversation.'
    );
  }
  if (messages.some((message) => !message.exactDate)) {
    notes.push(
      'Some lines said only "Today" or "Yesterday", which carries no date. Those ' +
        'were anchored to today, so their times are right but their dates may not be.'
    );
  }

  return reply(
    `Read **${added}** message${added === 1 ? '' : 's'} (${format}) into ` +
      `*${session.title || 'your open transcript'}*.` +
      (notes.length ? `\n\n${notes.map((note) => `• ${note}`).join('\n')}` : ''),
    { title: 'Imported', color: COLORS.good }
  );
}

export const TRANSCRIPT_COMMANDS = {
  [ADD_TO_TRANSCRIPT]: addToTranscript,
  start_transcript: startTranscript,
  end_transcript: endTranscript,
  transcript,
  transcripts,
  summarize,
  forget_transcript: forgetTranscript,
  import_transcript: importTranscript,
};
