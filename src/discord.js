const MAX_ATTEMPTS = 4;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Posts a message to a Discord incoming webhook.
 * Retries on rate limits (429) and transient 5xx/network errors.
 */
export async function sendToDiscord(webhookUrl, message, { fetchImpl = fetch, log = console } = {}) {
  let lastError;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    let response;
    try {
      response = await fetchImpl(webhookUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(message),
      });
    } catch (error) {
      lastError = error;
      if (attempt === MAX_ATTEMPTS) break;
      await sleep(2 ** attempt * 250);
      continue;
    }

    if (response.ok) return true;

    if (response.status === 429) {
      // Discord tells us exactly how long to wait, in seconds.
      let retryAfter = Number(response.headers.get('retry-after')) || 1;
      try {
        const body = await response.clone().json();
        if (Number.isFinite(body?.retry_after)) retryAfter = body.retry_after;
      } catch {
        /* header value is good enough */
      }
      lastError = new Error(`Discord rate limited (retry after ${retryAfter}s)`);
      if (attempt === MAX_ATTEMPTS) break;
      await sleep(Math.min(retryAfter * 1000 + 100, 15_000));
      continue;
    }

    const body = await response.text().catch(() => '');
    lastError = new Error(`Discord responded ${response.status}: ${body.slice(0, 500)}`);

    // 4xx other than 429 means the message itself is bad — retrying won't help.
    if (response.status < 500) break;
    if (attempt === MAX_ATTEMPTS) break;
    await sleep(2 ** attempt * 250);
  }

  log.error(`[discord] failed to deliver message: ${lastError?.message || 'unknown error'}`);
  return false;
}
