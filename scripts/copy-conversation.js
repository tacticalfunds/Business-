/**
 * Copies the Discord conversation currently on screen into a .txt file.
 *
 * For phones. Discord's mobile app cannot select more than one message, and
 * Discord web virtualises the message list — scrolling to extend a selection
 * destroys the elements the selection was anchored to, which is why dragging
 * across messages on a touchscreen keeps collapsing.
 *
 * This reads the messages already rendered in the page you are looking at and
 * writes them to a file. It is a more reliable copy-paste: no login, no API
 * call, no scrolling or fetching on your behalf, nothing but the DOM that is
 * already on your screen.
 *
 * The file it writes is in this app's own transcript format, so it goes
 * straight into /import_transcript. Timestamps come from Discord's own
 * `datetime` attributes, so dates are exact rather than guessed.
 *
 * Only what is rendered gets captured. Scroll up, run it again, and import
 * both files — overlapping runs de-duplicate themselves, because an imported
 * message is identified by its author, timestamp and text.
 *
 * Usage is in the README, under "Transcribing a DM with a friend".
 */
(() => {
  const pad = (n) => String(n).padStart(2, '0');

  /** `2026-08-26 17:41` in UTC, matching the transcript format. */
  const clock = (iso) => {
    const d = new Date(iso);
    return (
      `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ` +
      `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`
    );
  };

  /**
   * Text of a message body. innerText drops custom emoji, which render as
   * images, so those are put back as their :name: alt text.
   */
  const textOf = (node) => {
    if (!node) return '';
    const copy = node.cloneNode(true);
    for (const img of copy.querySelectorAll('img')) {
      img.replaceWith(document.createTextNode(img.alt || ''));
    }
    return (copy.innerText || copy.textContent || '').trim();
  };

  // Discord's class names are hashed and change between builds; these id
  // prefixes and element types have been stable for years.
  const nodes = document.querySelectorAll('li[id^="chat-messages-"], li[id^="message-"]');
  if (!nodes.length) {
    alert('No messages found. Open a conversation first, then run this again.');
    return;
  }

  const lines = [];
  let lastAuthor = 'unknown';

  for (const node of nodes) {
    // Consecutive messages from one person omit the name header, so the last
    // one seen carries forward — otherwise half a conversation loses its
    // attribution.
    const nameNode = node.querySelector('[class*="username"]');
    if (nameNode?.innerText?.trim()) lastAuthor = nameNode.innerText.trim();

    const timeNode = node.querySelector('time[datetime]');
    if (!timeNode) continue;

    const body = textOf(node.querySelector('[id^="message-content-"]'));
    const attachments = node.querySelectorAll(
      'a[href*="cdn.discordapp.com/attachments"], [class*="imageWrapper"]'
    ).length;
    if (!body && !attachments) continue;

    const suffix = attachments
      ? ` [${attachments} attachment${attachments === 1 ? '' : 's'}]`
      : '';
    const indented = body.split('\n').join('\n    ');
    lines.push(`[${clock(timeNode.getAttribute('datetime'))}] ${lastAuthor}: ${indented}${suffix}`);
  }

  if (!lines.length) {
    alert('Found messages but could not read any text. Discord may have changed its layout.');
    return;
  }

  const text =
    `Transcript: ${document.title.replace(/^\(\d+\)\s*/, '')}\n` +
    `Messages: ${lines.length}\n` +
    `${'─'.repeat(60)}\n\n${lines.join('\n')}\n`;

  // A download rather than the clipboard: on a phone the next step is
  // attaching a file to /import_transcript, and clipboard writes need a user
  // gesture a bookmarklet does not reliably count as.
  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `discord-conversation-${Date.now()}.txt`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);

  alert(
    `Saved ${lines.length} messages — only what's rendered on screen right now, ` +
      "which is normally all Discord keeps in memory at once. For more, scroll up " +
      'and run this again; nothing gets duplicated. Attach every file you save to ' +
      '/import_transcript.'
  );
})();
