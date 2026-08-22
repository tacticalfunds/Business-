import { referenceFor } from './reference.js';
import { classifyFulfillment, fulfillmentBadge, PICKUP, SHIPPING } from './fulfillment.js';

/**
 * Turns a Shopify order webhook payload into a Discord message body.
 * Shopify's REST order payload is loosely typed and fields go missing
 * depending on the topic and the app's scopes, so everything here is optional.
 */

const COLORS = {
  paid: 0x008060, // Shopify green
  created: 0x5c6ac4,
  cancelled: 0xd72c0d,
  refunded: 0xb98900,
  fulfilled: 0x2c6ecb,
};

const TOPIC_LABELS = {
  'orders/create': { verb: 'New order', color: COLORS.created },
  'orders/paid': { verb: 'Order paid', color: COLORS.paid },
  'orders/cancelled': { verb: 'Order cancelled', color: COLORS.cancelled },
  'orders/fulfilled': { verb: 'Order fulfilled', color: COLORS.fulfilled },
  'orders/updated': { verb: 'Order updated', color: COLORS.created },
  'refunds/create': { verb: 'Refund issued', color: COLORS.refunded },
};

/**
 * Shopify reports which sales channel an order came from in `source_name`.
 * Orders placed in the Shop app land here as `shop_app` — they are ordinary
 * Shopify orders, so the same webhook covers them.
 */
const SOURCE_LABELS = {
  web: 'Online store',
  shop_app: 'Shop app',
  pos: 'Point of sale',
  shopify_draft_order: 'Draft order',
  iphone: 'Shopify app (iPhone)',
  android: 'Shopify app (Android)',
  instagram: 'Instagram',
  facebook: 'Facebook',
  buy_button: 'Buy button',
};

const LIMITS = { title: 256, fieldName: 256, fieldValue: 1024, footer: 2048 };

export function truncate(text, max) {
  const str = String(text ?? '');
  if (str.length <= max) return str;
  return `${str.slice(0, Math.max(0, max - 1))}…`;
}

export function formatMoney(amount, currency) {
  const value = Number(amount);
  if (!Number.isFinite(value)) return null;
  if (!currency) return value.toFixed(2);
  try {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency,
      currencyDisplay: 'narrowSymbol',
    }).format(value);
  } catch {
    return `${value.toFixed(2)} ${currency}`;
  }
}

function orderTotal(order) {
  const amount =
    order.total_price_set?.shop_money?.amount ??
    order.current_total_price ??
    order.total_price;
  const currency =
    order.total_price_set?.shop_money?.currency_code ??
    order.currency ??
    order.presentment_currency;
  return formatMoney(amount, currency);
}

function customerLine(order) {
  const c = order.customer || {};
  const name =
    [c.first_name, c.last_name].filter(Boolean).join(' ') ||
    [order.shipping_address?.first_name, order.shipping_address?.last_name]
      .filter(Boolean)
      .join(' ') ||
    order.billing_address?.name;
  const email = order.email || order.contact_email || c.email;
  const parts = [name, email].filter(Boolean);
  if (!parts.length) return null;

  let line = parts.join(' · ');
  const orderCount = Number(c.orders_count);
  if (Number.isFinite(orderCount) && orderCount > 1) {
    line += ` (${orderCount} orders)`;
  } else if (orderCount === 1) {
    line += ' (first order)';
  }
  return line;
}

function locationLine(order) {
  const addr = order.shipping_address || order.billing_address;
  if (!addr) return null;
  return [addr.city, addr.province_code || addr.province, addr.country_code || addr.country]
    .filter(Boolean)
    .join(', ');
}

function lineItemLines(order, maxItems) {
  const items = Array.isArray(order.line_items) ? order.line_items : [];
  if (!items.length) return null;

  const shown = items.slice(0, maxItems).map((item) => {
    const qty = Number(item.quantity) || 1;
    const title = [item.title, item.variant_title].filter(Boolean).join(' – ');
    const price = formatMoney(item.price, order.currency);
    return `• ${qty} × ${title}${price ? ` — ${price}` : ''}`;
  });

  if (items.length > maxItems) {
    shown.push(`• …and ${items.length - maxItems} more item(s)`);
  }
  return truncate(shown.join('\n'), LIMITS.fieldValue);
}

function itemCount(order) {
  const items = Array.isArray(order.line_items) ? order.line_items : [];
  return items.reduce((sum, item) => sum + (Number(item.quantity) || 0), 0);
}

function adminUrl(order, shopDomain) {
  if (!shopDomain || !order.id) return undefined;
  const handle = shopDomain.replace(/\.myshopify\.com$/, '');
  return `https://admin.shopify.com/store/${handle}/orders/${order.id}`;
}

/**
 * @param {object} order Shopify webhook payload
 * @param {object} opts
 * @param {string} opts.topic e.g. "orders/paid"
 * @param {string} [opts.shopDomain] e.g. "my-store.myshopify.com"
 * @param {boolean} [opts.showCustomer] include name/email/location
 * @param {number} [opts.maxLineItems]
 * @param {string} [opts.mentionRoleId] Discord role to ping
 */
export function buildDiscordMessage(order, opts = {}) {
  const {
    topic = 'orders/create',
    shopDomain = '',
    showCustomer = true,
    maxLineItems = 10,
    mentionRoleId = '',
  } = opts;

  const meta = TOPIC_LABELS[topic] || { verb: 'Order event', color: COLORS.created };
  const orderName = order.name || (order.order_number ? `#${order.order_number}` : `#${order.id ?? ''}`);

  const fields = [];

  // Short reference code for this order, e.g. A36CF. Shopify still owns the
  // real order number; this is a compact handle for talking about an order in
  // chat and for /search_order.
  const reference = referenceFor(order.id);
  if (reference) fields.push({ name: 'Ref', value: `\`${reference}\``, inline: true });

  const fulfillment = classifyFulfillment(order);
  fields.push({ name: 'Fulfillment', value: fulfillment.label, inline: true });
  const total = orderTotal(order);
  if (total) fields.push({ name: 'Total', value: total, inline: true });

  const count = itemCount(order);
  if (count) fields.push({ name: 'Items', value: String(count), inline: true });

  const source = order.source_name;
  if (source) {
    fields.push({
      name: 'Channel',
      value: SOURCE_LABELS[source] || source,
      inline: true,
    });
  }

  if (showCustomer) {
    const customer = customerLine(order);
    if (customer) {
      fields.push({ name: 'Customer', value: truncate(customer, LIMITS.fieldValue), inline: false });
    }
    const location = locationLine(order);
    if (location) {
      fields.push({
        name: fulfillment.type === SHIPPING ? 'Ships to' : 'Customer location',
        value: location,
        inline: true,
      });
    }
  }

  const items = lineItemLines(order, maxLineItems);
  if (items) fields.push({ name: 'Products', value: items, inline: false });

  if (order.discount_codes?.length) {
    const codes = order.discount_codes.map((d) => d.code).filter(Boolean).join(', ');
    if (codes) fields.push({ name: 'Discount', value: truncate(codes, LIMITS.fieldValue), inline: true });
  }

  if (order.note) {
    fields.push({ name: 'Note', value: truncate(order.note, LIMITS.fieldValue), inline: false });
  }

  const embed = {
    // The badge goes in the title because it decides what happens next: a
    // pickup needs nobody, a shipment needs someone to pack it.
    title: truncate(`${meta.verb} ${orderName} · ${fulfillmentBadge(fulfillment.type)}`.trim(), LIMITS.title),
    color: meta.color,
    fields: fields.slice(0, 25),
    timestamp: order.created_at || order.processed_at || new Date().toISOString(),
  };

  const url = adminUrl(order, shopDomain);
  if (url) embed.url = url;
  if (shopDomain) embed.footer = { text: truncate(shopDomain, LIMITS.footer) };

  const message = { embeds: [embed] };
  if (mentionRoleId) {
    message.content = `<@&${mentionRoleId}>`;
    // Only allow the one role we intend to ping; never @everyone.
    message.allowed_mentions = { parse: [], roles: [mentionRoleId] };
  } else {
    message.allowed_mentions = { parse: [] };
  }
  return message;
}

/**
 * Collapses a backlog of orders into a single message. Used when the delivery
 * queue is deeper than the batch threshold — during a product drop, one
 * "12 orders, $1,430" message is more useful than twelve pings, and it keeps
 * delivery well inside Discord's per-channel rate limit.
 */
export function buildBatchMessage(orders, opts = {}) {
  const { shopDomain = '', maxLineItems = 5 } = opts;

  let revenue = 0;
  let currency = null;
  const productCounts = new Map();

  for (const order of orders) {
    const amount = Number(order.total_price ?? order.current_total_price);
    if (Number.isFinite(amount)) revenue += amount;
    currency ||= order.currency;

    for (const item of order.line_items || []) {
      const qty = Number(item.quantity) || 0;
      productCounts.set(item.title, (productCounts.get(item.title) || 0) + qty);
    }
  }

  const top = [...productCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, maxLineItems)
    .map(([title, qty]) => `• ${qty} × ${title}`)
    .join('\n');

  const fields = [
    { name: 'Orders', value: String(orders.length), inline: true },
  ];

  const total = formatMoney(revenue, currency);
  if (total) fields.push({ name: 'Revenue', value: total, inline: true });

  const average = formatMoney(revenue / orders.length, currency);
  if (average) fields.push({ name: 'Average', value: average, inline: true });

  if (top) fields.push({ name: 'Top products', value: truncate(top, LIMITS.fieldValue), inline: false });

  const names = orders
    .map((order) => order.name)
    .filter(Boolean);
  if (names.length) {
    fields.push({
      name: 'Included',
      value: truncate(names.join(', '), LIMITS.fieldValue),
      inline: false,
    });
  }

  const embed = {
    title: `${orders.length} orders`,
    color: COLORS.paid,
    fields,
    timestamp: new Date().toISOString(),
  };
  if (shopDomain) embed.footer = { text: truncate(shopDomain, LIMITS.footer) };

  return { embeds: [embed], allowed_mentions: { parse: [] } };
}
