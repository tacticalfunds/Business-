import { buildDiscordMessage, formatMoney, truncate } from './format.js';
import { toCsv } from './csv.js';
import { EPHEMERAL } from './interactions.js';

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
  const [summary, top] = await Promise.all([
    store.summary(since),
    store.topProducts(since, 5),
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

  const healthy = queue.depth === 0 && pending === 0 && queue.dropped === 0;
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

export const COMMANDS = {
  daily_summary: dailySummary,
  search_order: searchOrder,
  export: exportSellers,
  view_queue: viewQueue,
  escalate_order: escalateOrder,
};
