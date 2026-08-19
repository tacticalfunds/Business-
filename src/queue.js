/**
 * Single-worker delivery queue.
 *
 * Every webhook used to call Discord inline and independently, so a burst
 * produced N concurrent POSTs that all got rate limited, all read the same
 * retry_after, and all woke up together — a thundering herd that then dropped
 * messages once each exhausted its attempts.
 *
 * Draining serially fixes that by construction: there is only ever one request
 * in flight, so when Discord says "wait 800ms" the backpressure applies to
 * everything behind it automatically.
 *
 * Items are already durably recorded in Postgres before they get here, so a
 * delivery that fails is logged and dropped rather than requeued — a missed
 * notification is cosmetic, and requeuing risks a poison item blocking the
 * queue forever.
 */
export function createQueue({
  deliver,
  deliverBatch = null,
  // Above this depth the backlog is collapsed into one summary message
  // instead of drained one at a time.
  batchThreshold = 10,
  maxDepth = 10_000,
  log = console,
}) {
  const items = [];
  let running = false;
  let dropped = 0;

  async function drain() {
    if (running) return;
    running = true;
    try {
      while (items.length) {
        if (deliverBatch && items.length >= batchThreshold) {
          const batch = items.splice(0, items.length);
          log.info(`[queue] collapsing ${batch.length} pending items into a summary`);
          await deliverBatch(batch).catch((error) =>
            log.error(`[queue] batch delivery failed: ${error.message}`)
          );
          continue;
        }

        const item = items.shift();
        await deliver(item).catch((error) =>
          log.error(`[queue] delivery failed: ${error.message}`)
        );
      }
    } finally {
      running = false;
    }
  }

  return {
    push(item) {
      if (items.length >= maxDepth) {
        dropped += 1;
        log.error(`[queue] at max depth ${maxDepth}, dropping item (${dropped} dropped total)`);
        return false;
      }
      items.push(item);
      // Deliberately not awaited: the caller is a webhook handler that must
      // return to Shopify promptly.
      drain();
      return true;
    },

    /** Resolves once the backlog is empty. Used by tests and shutdown. */
    async idle() {
      while (running || items.length) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    },

    get depth() {
      return items.length;
    },
    get dropped() {
      return dropped;
    },
  };
}
