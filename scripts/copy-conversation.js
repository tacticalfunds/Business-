/**
 * Copies a whole Discord conversation into a .txt file, on a phone.
 *
 * Discord's mobile app cannot select more than one message, and Discord web
 * virtualises the message list — scrolling to extend a selection destroys the
 * elements the selection was anchored to, which is why dragging across
 * messages on a touchscreen keeps collapsing. There's also no way to read
 * history that isn't rendered: Discord doesn't just hide off-screen messages,
 * it throws the elements away.
 *
 * So this does what scrolling up by hand would: it captures whatever is on
 * screen, scrolls to the top of what's currently loaded (which is exactly
 * what triggers Discord's own "load more history" fetch), waits for that to
 * land, and repeats — until scrolling further stops turning up anything new.
 * Nothing here calls Discord's API directly or reads any login token; it only
 * ever touches the DOM the same way your thumb would.
 *
 * The file it writes is in this app's own transcript format, so it goes
 * straight into /import_transcript. Timestamps come from Discord's own
 * `datetime` attributes, so dates are exact rather than guessed. A very long
 * conversation is split across several files to stay under
 * /import_transcript's 5 MB limit — each one imports on its own.
 *
 * The save is a button you tap, not an automatic download. A download
 * triggered from inside a long scroll-and-wait loop can get silently blocked
 * — most browsers only allow it inside an actual tap, and by the time the
 * loop finishes that window has long since closed. Tapping the button is a
 * fresh, real tap.
 *
 * Usage is in the README, under "Transcribing a DM with a friend".
 */
(async () => {
  // If anything below throws, the previous version failed completely
  // silently — no badge, no alert, nothing to tell you it even ran. This
  // guarantees you see *something* either way.
  try {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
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

  /**
   * The scrollable message pane. Discord's own class names are hashed and
   * change between builds, so this walks up from a message element to the
   * nearest ancestor that actually scrolls vertically, rather than naming a
   * class directly.
   */
  function findScroller() {
    const anyMessage = document.querySelector('li[id^="chat-messages-"], li[id^="message-"]');
    let el = anyMessage?.parentElement;
    while (el && el !== document.body) {
      const style = getComputedStyle(el);
      const scrollsY = style.overflowY === 'auto' || style.overflowY === 'scroll';
      if (scrollsY && el.scrollHeight > el.clientHeight + 20) return el;
      el = el.parentElement;
    }
    return null;
  }

  /** Small floating status the loop updates, since alert() would block it. */
  function status(text) {
    let badge = document.getElementById('__transcript_grab_status');
    if (!badge) {
      badge = document.createElement('div');
      badge.id = '__transcript_grab_status';
      badge.style.cssText =
        'position:fixed;top:8px;left:50%;transform:translateX(-50%);z-index:2147483647;' +
        'background:#111;color:#fff;padding:8px 14px;border-radius:10px;' +
        'font:14px -apple-system,system-ui,sans-serif;box-shadow:0 2px 10px rgba(0,0,0,.4);' +
        'max-width:88vw;text-align:center;';
      document.body.appendChild(badge);
    }
    badge.textContent = text;
    return badge;
  }

  /** Replaces the status with a button. Tapping it is a fresh user gesture. */
  function showButton(label, onTap) {
    const badge = status('');
    const button = document.createElement('button');
    button.textContent = label;
    button.style.cssText =
      'font:14px -apple-system,system-ui,sans-serif;padding:6px 14px;border-radius:8px;' +
      'border:none;background:#5865f2;color:#fff;';
    button.onclick = onTap;
    badge.appendChild(button);
  }

  // Keyed by the message's own DOM id so the same message seen across many
  // scroll rounds is captured once, not once per round.
  const seen = new Map();

  function captureVisible() {
    const nodes = document.querySelectorAll('li[id^="chat-messages-"], li[id^="message-"]');
    let lastAuthor = 'unknown';
    let added = 0;

    for (const node of nodes) {
      // Consecutive messages from one person omit the name header, so the
      // last one seen carries forward — otherwise half a conversation loses
      // its attribution.
      const nameNode = node.querySelector('[class*="username"]');
      if (nameNode?.innerText?.trim()) lastAuthor = nameNode.innerText.trim();

      const timeNode = node.querySelector('time[datetime]');
      if (!timeNode) continue;

      const key = node.id || `${timeNode.getAttribute('datetime')}|${lastAuthor}`;
      if (seen.has(key)) continue;

      const body = textOf(node.querySelector('[id^="message-content-"]'));
      const attachments = node.querySelectorAll(
        'a[href*="cdn.discordapp.com/attachments"], [class*="imageWrapper"]'
      ).length;
      if (!body && !attachments) continue;

      seen.set(key, { author: lastAuthor, content: body, attachments, sentAt: timeNode.getAttribute('datetime') });
      added += 1;
    }
    return added;
  }

  captureVisible();

  const scroller = findScroller();
  if (!scroller) {
    status(`Could not find the scrollable list — saved only what was on screen (${seen.size}).`);
    await sleep(1500);
  } else {
    // Safety caps so a page that never stabilises can't loop forever. 220
    // rounds at up to ~4s each is roughly 15 minutes worst case, generous for
    // even a very long DM history.
    const MAX_ROUNDS = 220;
    const NO_PROGRESS_LIMIT = 5;
    let noProgress = 0;

    for (let round = 0; round < MAX_ROUNDS && noProgress < NO_PROGRESS_LIMIT; round++) {
      status(`Loading history… ${seen.size} messages so far`);

      const heightBefore = scroller.scrollHeight;
      scroller.scrollTop = 0;

      // Poll rather than sleep a fixed guess: wait for the height to grow,
      // then wait for it to stop changing, so capture only runs once
      // Discord's fetch-and-render for this round has actually finished.
      let lastHeight = scroller.scrollHeight;
      let stableTicks = 0;
      for (let tick = 0; tick < 30 && stableTicks < 2; tick++) {
        await sleep(200);
        const h = scroller.scrollHeight;
        if (h === lastHeight) stableTicks += 1;
        else {
          stableTicks = 0;
          lastHeight = h;
        }
      }

      const grew = lastHeight !== heightBefore;
      const added = captureVisible();
      noProgress = !grew && !added ? noProgress + 1 : 0;
    }

    status(`Reached the top — captured ${seen.size} messages.`);
    await sleep(500);
  }

  const messages = [...seen.values()].sort((a, b) => new Date(a.sentAt) - new Date(b.sentAt));

  if (!messages.length) {
    status('No messages found. Open a conversation first, then run this again.');
    setTimeout(() => document.getElementById('__transcript_grab_status')?.remove(), 4000);
    return;
  }

  const lineFor = (m) => {
    const suffix = m.attachments
      ? ` [${m.attachments} attachment${m.attachments === 1 ? '' : 's'}]`
      : '';
    const indented = m.content.split('\n').join('\n    ');
    return `[${clock(m.sentAt)}] ${m.author}: ${indented}${suffix}`;
  };

  // Split by rendered byte size, not message count, so this actually respects
  // /import_transcript's 5 MB cap regardless of how long individual messages
  // run. 3 MB leaves comfortable margin under it.
  const CHUNK_BYTES = 3 * 1024 * 1024;
  const chunks = [];
  let current = [];
  let currentBytes = 0;
  for (const message of messages) {
    const line = lineFor(message);
    const bytes = new Blob([line]).size + 1;
    if (current.length && currentBytes + bytes > CHUNK_BYTES) {
      chunks.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(line);
    currentBytes += bytes;
  }
  if (current.length) chunks.push(current);

  const title = document.title.replace(/^\(\d+\)\s*/, '');

  function saveChunk(index) {
    const label = chunks.length > 1 ? ` (part ${index + 1} of ${chunks.length})` : '';
    const text = `Transcript: ${title}${label}\nMessages: ${chunks[index].length}\n${'─'.repeat(60)}\n\n${chunks[index].join('\n')}\n`;

    const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
    const link = document.createElement('a');
    link.href = url;
    link.download =
      chunks.length > 1
        ? `discord-conversation-${Date.now()}-part${index + 1}.txt`
        : `discord-conversation-${Date.now()}.txt`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);

    if (index + 1 < chunks.length) {
      showButton(`Save part ${index + 2} of ${chunks.length}`, () => saveChunk(index + 1));
    } else {
      status(
        `Saved ${messages.length} messages` +
          (chunks.length > 1 ? ` across ${chunks.length} files` : '') +
          '. Attach them to /import_transcript.'
      );
      setTimeout(() => document.getElementById('__transcript_grab_status')?.remove(), 6000);
    }
  }

  showButton(
    chunks.length > 1
      ? `Save part 1 of ${chunks.length} (${messages.length} messages)`
      : `Save ${messages.length} messages`,
    () => saveChunk(0)
  );
  } catch (error) {
    document.getElementById('__transcript_grab_status')?.remove();
    alert('copy-conversation.js hit an error:\n\n' + (error?.stack || error?.message || String(error)));
  }
})();
