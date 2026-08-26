import { buildDiscordMessage, formatMoney, truncate } from './format.js';
import { toCsv } from './csv.js';
import { EPHEMERAL } from './interactions.js';
import { buildSampleOrder } from './sample-order.js';
import { classifyFulfillment } from './fulfillment.js';
import { TRANSCRIPT_COMMANDS } from './transcript-commands.js';

/**
 * Slash command implementations.
 *
 * Each returns either a message object, or {message, file} when it has an
 * attachment. All of them read the purchase log rather than calling Shopify,
 * so they answer in a single query and cost no Admin API quota.
 */

const COLORS = { info: 0x5c6ac4, good: 0x008060, warn: 0xb98900, bad: 0xd72c0d };

const startOfToday = () => {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString();
};

function embed(fields, { title, color = COLORS.info, description, footer }) {
  const body = { title, color, fields: fields.slice(0, 25) };
  if (description) body.description = truncate(description, 4096);
  if (footer) body.footer = { text: truncate(footer, 2048) };
  return { embeds: [body], allowed_mentions: { parse: [] } };
}

/** /daily_summary — orders, revenue and best sellers since midnight UTC. */
export async function dailySummary({ store, config }) {
  const since = startOfToday();
  const [summary, top, split] = await Promise.all([
    store.summary(since),
    store.topProducts(since, 5),
    store.fulfillmentSplit(since),
  ]);

  const orders = Number(summary.orders) || 0;
  const revenue = Number(summary.revenue) || 0;
  const currency = summary.currency || 'USD';

  if (orders === 0) {
    return embed([], {
      title: 'Today so far',
      description: 'No orders recorded yet today.',
      footer: config.shopDomain || undefined,
    });
  }

  const fields = [
    { name: 'Orders', value: String(orders), inline: true },
    { name: 'Revenue', value: formatMoney(revenue, currency) ?? '—', inline: true },
    { name: 'Average', value: formatMoney(revenue / orders, currency) ?? '—', inline: true },
  ];

  // How many still need packing is the number anyone acts on.
  const toShip = split.find((row) => row.type === 'shipping');
  const pickedUp = split.find((row) => row.type === 'pickup');
  if (toShip || pickedUp) {
    fields.push({
      name: 'To ship / picked up',
      value: `📦 ${toShip?.orders ?? 0}  ·  🏪 ${pickedUp?.orders ?? 0}`,
      inline: true,
    });
  }

  if (top.length) {
    fields.push({
      name: 'Best sellers',
      value: truncate(
        top.map((row) => `• ${row.units} × ${row.name}`).join('\n'),
        1024
      ),
      inline: false,
    });
  }

  return embed(fields, {
    title: 'Today so far',
    color: COLORS.good,
    footer: config.shopDomain || undefined,
  });
}

/** /search_order <order> — look up one order from the log. */
export async function searchOrder({ store, config, options }) {
  const query = options.order_number;
  const row = await store.findOrder(query);

  if (!row) {
    return {
      ...embed([], {
        title: `No order matching "${query}"`,
        color: COLORS.warn,
        description:
          'Nothing matches that. Try the order number (`1042`), the reference ' +
          'code (`A36CF`), or the Shopify order id. The log only covers orders ' +
          'received since this app started running — older ones are in the Shopify admin.',
      }),
      flags: EPHEMERAL,
    };
  }

  // Reuse the notification formatter so a looked-up order reads identically
  // to the one that was announced when it came in.
  const message = buildDiscordMessage(row.payload, {
    topic: row.topic,
    shopDomain: row.shop_domain || config.shopDomain,
    showCustomer: config.showCustomer,
    maxLineItems: config.maxLineItems,
    mentionRoleId: '',
  });

  const extra = [];
  extra.push({
    name: 'Announced',
    value: row.notified_at ? `<t:${Math.floor(new Date(row.notified_at).getTime() / 1000)}:R>` : 'not yet',
    inline: true,
  });
  if (row.escalated_at) {
    extra.push({
      name: 'Escalated',
      value: `by ${row.escalated_by || 'unknown'}${row.escalation_note ? ` — ${row.escalation_note}` : ''}`,
      inline: false,
    });
  }

  message.embeds[0].fields = [...message.embeds[0].fields, ...extra].slice(0, 25);
  if (row.escalated_at) message.embeds[0].color = COLORS.bad;
  return message;
}

/** /export — sales as a CSV attachment. */
export async function exportSellers({ store, options }) {
  const groupBy = options.group_by || 'product';
  const days = Number(options.days ?? 0);
  const since = days > 0 ? new Date(Date.now() - days * 86_400_000).toISOString() : new Date(0).toISOString();

  const rows = await store.productSales({ since, groupBy });

  if (!rows.length) {
    return {
      ...embed([], {
        title: 'Nothing to export',
        color: COLORS.warn,
        description: days > 0 ? `No sales recorded in the last ${days} days.` : 'The purchase log is empty.',
      }),
      flags: EPHEMERAL,
    };
  }

  const columns =
    groupBy === 'vendor'
      ? ['vendor', 'units', 'gross', 'discounts', 'net', 'orders', 'currency', 'first_sold_at', 'last_sold_at']
      : ['product', 'vendor', 'sku', 'units', 'gross', 'discounts', 'net', 'orders', 'currency', 'first_sold_at', 'last_sold_at'];

  const shaped = rows.map((row) => {
    const out = { [groupBy === 'vendor' ? 'vendor' : 'product']: row.name };
    if (groupBy === 'product') {
      out.vendor = row.vendor;
      out.sku = row.sku;
    }
    out.units = row.units;
    out.gross = row.gross;
    out.discounts = row.discounts;
    out.net = row.net;
    out.orders = row.orders;
    out.currency = row.currency;
    out.first_sold_at = row.first_sold instanceof Date ? row.first_sold.toISOString() : row.first_sold;
    out.last_sold_at = row.last_sold instanceof Date ? row.last_sold.toISOString() : row.last_sold;
    return out;
  });

  const units = rows.reduce((sum, row) => sum + Number(row.units || 0), 0);
  const net = rows.reduce((sum, row) => sum + Number(row.net || 0), 0);
  const window = days > 0 ? `last ${days} days` : 'all time';
  const stamp = new Date().toISOString().slice(0, 10);

  return {
    message: embed(
      [
        { name: groupBy === 'vendor' ? 'Vendors' : 'Products', value: String(rows.length), inline: true },
        { name: 'Units', value: String(units), inline: true },
        { name: 'Net', value: formatMoney(net, rows[0].currency) ?? '—', inline: true },
      ],
      { title: `Sales export — ${window}`, color: COLORS.good }
    ),
    file: {
      filename: `sellers-by-${groupBy}-${stamp}.csv`,
      contentType: 'text/csv',
      content: toCsv(shaped, columns),
    },
  };
}

/** /view_queue — delivery backlog and anything still unannounced. */
export async function viewQueue({ store, queue }) {
  const pending = await store.pendingCount();

  const fields = [
    { name: 'In delivery queue', value: String(queue.depth), inline: true },
    { name: 'Recorded, not announced', value: String(pending), inline: true },
    { name: 'Dropped this run', value: String(queue.dropped), inline: true },
  ];

  const waiting = await store.unshipped(10);
  if (waiting.length) {
    fields.push({
      name: 'Waiting to ship',
      value: truncate(
        waiting
          .map((row) => `• ${row.order_name || '(unnamed)'}${row.reference_code ? ` \`${row.reference_code}\`` : ''}${row.is_test ? ' _(test)_' : ''}`)
          .join('\n'),
        1024
      ),
      inline: false,
    });
  }

  const escalated = await store.escalations(5);
  if (escalated.length) {
    fields.push({
      name: 'Escalated orders',
      value: truncate(
        escalated
          .map((row) => `• ${row.order_name || '(unnamed)'} — ${row.escalation_note || 'no note'}`)
          .join('\n'),
        1024
      ),
      inline: false,
    });
  }

  const healthy = queue.depth === 0 && pending === 0 && queue.dropped === 0 && waiting.length === 0;
  return {
    ...embed(fields, {
      title: healthy ? 'Queue clear' : 'Queue status',
      color: healthy ? COLORS.good : COLORS.warn,
      description: pending > 0 ? 'Run `npm run replay` to re-send unannounced purchases.' : undefined,
    }),
    flags: EPHEMERAL,
  };
}

/** /escalate_order <order> [reason] — flag an order for follow-up. */
export async function escalateOrder({ store, config, options, invoker }) {
  const query = options.order_number;
  const note = options.reason || null;
  const row = await store.findOrder(query);

  if (!row) {
    return {
      ...embed([], {
        title: `No order matching "${query}"`,
        color: COLORS.warn,
        description: 'Nothing in the purchase log matches that, so there is nothing to escalate.',
      }),
      flags: EPHEMERAL,
    };
  }

  const updated = await store.escalate(row.id, { by: invoker.name, note });

  const fields = [
    { name: 'Order', value: updated.order_name || String(row.order_id ?? row.id), inline: true },
    {
      name: 'Total',
      value: formatMoney(row.total_price, row.currency) ?? '—',
      inline: true,
    },
    { name: 'Raised by', value: invoker.name, inline: true },
  ];
  if (note) fields.push({ name: 'Reason', value: truncate(note, 1024), inline: false });

  const message = embed(fields, {
    title: 'Order escalated',
    color: COLORS.bad,
    footer: row.shop_domain || config.shopDomain || undefined,
  });

  // Escalation is the one command that should reach the team, not just the
  // person who ran it, so it pings the escalation role if one is configured.
  const role = config.escalationRoleId || config.mentionRoleId;
  if (role) {
    message.content = `<@&${role}>`;
    message.allowed_mentions = { parse: [], roles: [role] };
  }
  return message;
}

/** /escalations — everything currently flagged, oldest first. */
export async function escalations({ store }) {
  const rows = await store.openEscalations(20);

  if (!rows.length) {
    return {
      ...embed([], { title: 'No open escalations', color: COLORS.good }),
      flags: EPHEMERAL,
    };
  }

  const lines = rows.map((row) => {
    const when = Math.floor(new Date(row.escalated_at).getTime() / 1000);
    const ref = row.reference_code ? ` \`${row.reference_code}\`` : '';
    const note = row.escalation_note ? ` — ${row.escalation_note}` : '';
    return `• **${row.order_name || '(unnamed)'}**${ref} <t:${when}:R> by ${row.escalated_by || 'unknown'}${note}`;
  });

  return embed([], {
    title: `${rows.length} open escalation${rows.length === 1 ? '' : 's'}`,
    color: COLORS.warn,
    description: truncate(lines.join('\n'), 4096),
    footer: 'Oldest first. Clear one with /resolve_order',
  });
}

/** /resolve_order — clears an escalation. The inverse of /escalate_order. */
export async function resolveOrder({ store, options, invoker }) {
  const query = options.order_number;
  const row = await store.findOrder(query);

  if (!row) {
    return {
      ...embed([], {
        title: `No order matching "${query}"`,
        color: COLORS.warn,
        description: 'Try the order number, the reference code, or the Shopify order id.',
      }),
      flags: EPHEMERAL,
    };
  }

  const resolved = await store.resolveEscalation(row.id, { by: invoker.name, note: options.note });

  if (!resolved) {
    return {
      ...embed([], {
        title: `${row.order_name || query} was not escalated`,
        color: COLORS.info,
        description: 'Nothing to resolve. `/escalations` lists what is currently open.',
      }),
      flags: EPHEMERAL,
    };
  }

  const fields = [
    { name: 'Order', value: resolved.order_name || query, inline: true },
    { name: 'Resolved by', value: invoker.name, inline: true },
  ];
  if (options.note) fields.push({ name: 'Note', value: truncate(options.note, 1024), inline: false });

  return embed(fields, { title: 'Escalation resolved', color: COLORS.good });
}

/** /last_received — proves Shopify is still reaching us. */
export async function lastReceived({ store, config }) {
  const last = await store.lastReceived();

  if (!last) {
    return {
      ...embed([], {
        title: 'Nothing received yet',
        color: COLORS.warn,
        description:
          'No webhook has ever reached this app. Check the subscription with ' +
          '`npm run list-webhooks`, and that the callback URL points here.',
      }),
      flags: EPHEMERAL,
    };
  }

  const seconds = Math.floor(new Date(last.received_at).getTime() / 1000);
  const hoursAgo = (Date.now() - new Date(last.received_at).getTime()) / 3_600_000;

  // Silence is the dangerous failure: a disabled webhook subscription looks
  // exactly like a quiet sales day.
  const stale = hoursAgo > 24;

  return {
    ...embed(
      [
        { name: 'Last event', value: last.topic, inline: true },
        { name: 'Order', value: last.order_name || '—', inline: true },
        { name: 'When', value: `<t:${seconds}:R>`, inline: true },
      ],
      {
        title: stale ? 'Nothing received in over 24 hours' : 'Shopify is reaching us',
        color: stale ? COLORS.warn : COLORS.good,
        description: stale
          ? 'That may just be a quiet day — or the webhook subscription may have ' +
            'been disabled after repeated delivery failures. `npm run list-webhooks` confirms.'
          : undefined,
      }
    ),
    flags: EPHEMERAL,
  };
}

/** /diagnose — one command answering "is this actually wired up?". */
export async function diagnose({ store, queue, config }) {
  const checks = [];
  let worst = COLORS.good;

  const note = (ok, label, detail) => {
    checks.push(`${ok ? '✅' : '⚠️'} **${label}** — ${detail}`);
    if (!ok) worst = COLORS.warn;
  };

  // Database
  let counts = [];
  try {
    counts = await store.topicCounts(null);
    note(true, 'Database', 'reachable, schema current');
  } catch (error) {
    note(false, 'Database', error.message);
    return embed([], { title: 'Diagnostics', color: COLORS.bad, description: checks.join('\n') });
  }

  // Shopify reaching us
  const last = await store.lastReceived();
  if (!last) {
    note(false, 'Shopify webhooks', 'nothing ever received — check the subscription');
  } else {
    const hoursAgo = (Date.now() - new Date(last.received_at).getTime()) / 3_600_000;
    const when = `<t:${Math.floor(new Date(last.received_at).getTime() / 1000)}:R>`;
    note(hoursAgo <= 24, 'Shopify webhooks', `last ${last.topic} ${when}`);
  }

  // Delivery health
  const pending = await store.pendingCount();
  note(pending === 0, 'Discord delivery', pending === 0 ? 'nothing pending' : `${pending} recorded but not announced — run \`npm run replay\``);
  note(queue.dropped === 0, 'Queue', `depth ${queue.depth}, dropped ${queue.dropped} this run`);

  // Escalations
  const open = await store.openEscalations(1);
  note(true, 'Escalations', open.length ? `${open.length}+ open, see \`/escalations\`` : 'none open');

  // Profiles
  const customers = await store.customerCount();
  note(true, 'Customer profiles', `${customers} recorded`);

  // Config
  note(Boolean(config.shopDomain), 'Shop lock', config.shopDomain || 'not set — accepts any shop that passes HMAC');
  note(Boolean(config.discordApplicationId), 'Slash commands', config.discordApplicationId ? 'configured' : 'not configured');

  const topics = counts.length
    ? counts.map((row) => `\`${row.topic}\` ${row.n}`).join(' · ')
    : 'none yet';

  return {
    ...embed([{ name: 'Topics logged', value: truncate(topics, 1024), inline: false }], {
      title: 'Diagnostics',
      color: worst,
      description: checks.join('\n'),
      footer: config.shopDomain || undefined,
    }),
    flags: EPHEMERAL,
  };
}

/** /customer — profile and order history for one person. */
export async function customer({ store, options, config }) {
  const query = options.query;
  const found = await store.findCustomer(query);

  if (!found) {
    return {
      ...embed([], {
        title: `No customer matching "${query}"`,
        color: COLORS.warn,
        description:
          'Try their email address or Shopify customer id. Profiles are built ' +
          'from orders received since this app started running.',
      }),
      flags: EPHEMERAL,
    };
  }

  const name = [found.first_name, found.last_name].filter(Boolean).join(' ') || '(no name on file)';
  const stats = found.stats || {};
  const orders = Number(stats.orders) || 0;
  const spend = Number(stats.spend) || 0;
  const currency = stats.currency || 'USD';

  const fields = [
    { name: 'Orders', value: String(orders), inline: true },
    { name: 'Lifetime value', value: formatMoney(spend, currency) ?? '—', inline: true },
  ];
  if (orders > 0) {
    fields.push({ name: 'Average order', value: formatMoney(spend / orders, currency) ?? '—', inline: true });
  }
  if (found.email) fields.push({ name: 'Email', value: found.email, inline: false });

  const location = [found.city, found.province, found.country].filter(Boolean).join(', ');
  if (location) fields.push({ name: 'Location', value: location, inline: true });

  if (stats.first_order_at) {
    fields.push({
      name: 'First order',
      value: `<t:${Math.floor(new Date(stats.first_order_at).getTime() / 1000)}:R>`,
      inline: true,
    });
  }
  if (stats.last_order_at) {
    fields.push({
      name: 'Last order',
      value: `<t:${Math.floor(new Date(stats.last_order_at).getTime() / 1000)}:R>`,
      inline: true,
    });
  }

  return {
    ...embed(fields, {
      title: name,
      color: orders > 1 ? COLORS.good : COLORS.info,
      footer: config.shopDomain || undefined,
    }),
    // Customer records are personal data; keep them out of the public channel.
    flags: EPHEMERAL,
  };
}

/**
 * /test_order — pushes a fake order through the real pipeline.
 *
 * Flagged is_test so it never reaches revenue figures, exports or
 * /daily_summary. Without that, one test would quietly inflate your numbers
 * forever, which is worse than having no test command at all.
 */
export async function testOrder({ store, queue, config, options, invoker }) {
  const onSite = options.type === 'onsite';
  const order = buildSampleOrder({ onSite });

  const record = await store.record({
    webhookId: `test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    topic: 'orders/paid',
    shopDomain: config.shopDomain || 'test-store.myshopify.com',
    order,
    rawBody: Buffer.from(JSON.stringify(order)),
    isTest: true,
  });

  // Goes out through the same queue as a real order, so this exercises
  // formatting, batching and delivery exactly as production does.
  queue.push({
    order,
    topic: 'orders/paid',
    shopDomain: config.shopDomain || 'test-store.myshopify.com',
    rowId: record.id,
  });

  return {
    ...embed(
      [
        { name: 'Order', value: order.name, inline: true },
        { name: 'Type', value: onSite ? 'On site' : 'Shipping', inline: true },
      ],
      {
        title: 'Test order sent',
        color: COLORS.info,
        description:
          'It should appear in the channel now. It is flagged as a test, so it ' +
          'is excluded from revenue, exports and `/daily_summary`. Remove all ' +
          'test orders with `/clear_tests`.',
      }
    ),
    flags: EPHEMERAL,
  };
}

/** /ship — marks an order as gone out, optionally with a tracking number. */
export async function ship({ store, config, options, invoker }) {
  const query = options.order_number;
  const row = await store.findOrder(query);

  if (!row) {
    return {
      ...embed([], {
        title: `No order matching "${query}"`,
        color: COLORS.warn,
        description: 'Try the order number, the reference code, or the Shopify order id.',
      }),
      flags: EPHEMERAL,
    };
  }

  const type = row.fulfillment_type || classifyFulfillment(row.payload || {}).type;
  if (type === 'pickup') {
    return {
      ...embed([], {
        title: `${row.order_name || query} was collected on site`,
        color: COLORS.info,
        description: 'There is nothing to ship — the customer already has it.',
      }),
      flags: EPHEMERAL,
    };
  }

  const shipped = await store.markShipped(row.id, { by: invoker.name, tracking: options.tracking });

  if (!shipped) {
    return {
      ...embed([], {
        title: `${row.order_name || query} is already marked shipped`,
        color: COLORS.info,
        description: 'Nothing changed. `/view_queue` shows what is still waiting.',
      }),
      flags: EPHEMERAL,
    };
  }

  const fields = [
    { name: 'Order', value: shipped.order_name || query, inline: true },
    { name: 'Shipped by', value: invoker.name, inline: true },
  ];
  if (shipped.tracking_number) {
    fields.push({ name: 'Tracking', value: shipped.tracking_number, inline: false });
  }

  // Deliberately visible: the rest of the team needs to know it has gone.
  return embed(fields, {
    title: 'Order shipped',
    color: COLORS.good,
    footer: row.shop_domain || config.shopDomain || undefined,
  });
}

/** /clear_tests — removes every test order. */
export async function clearTests({ store }) {
  const removed = await store.clearTests();
  return {
    ...embed([], {
      title: removed ? `Removed ${removed} test order${removed === 1 ? '' : 's'}` : 'No test orders to remove',
      color: COLORS.good,
      description: removed ? 'Real orders were not touched.' : undefined,
    }),
    flags: EPHEMERAL,
  };
}

export const COMMANDS = {
  daily_summary: dailySummary,
  search_order: searchOrder,
  export: exportSellers,
  view_queue: viewQueue,
  escalate_order: escalateOrder,
  resolve_order: resolveOrder,
  escalations,
  last_received: lastReceived,
  diagnose,
  customer,
  test_order: testOrder,
  ship,
  clear_tests: clearTests,
  ...TRANSCRIPT_COMMANDS,
};
