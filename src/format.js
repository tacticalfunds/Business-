import { referenceFor } from './reference.js';
import { classifyFulfillment, fulfillmentBadge, PICKUP, SHIPPING, DIGITAL } from './fulfillment.js';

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

/**
 * The embed's left bar, chosen by what has to happen next rather than by
 * topic — that is the distinction worth seeing from across a room.
 */
const FULFILLMENT_COLORS = {
  [PICKUP]: 0xeb459e,   // pink — on site, nothing to do
  [SHIPPING]: 0x57f287, // green — needs packing and posting
  [DIGITAL]: 0x5c6ac4,  // neutral — nothing physical either way
};

/**
 * Topics where something has gone wrong keep their own colour: on a
 * cancellation or refund, "this needs attention" matters more than how the
 * order would have been handed over.
 */
const ALERT_TOPICS = new Set(['orders/cancelled', 'refunds/create']);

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

/**
 * Name, phone and email, one per line — the details you would need to contact
 * someone about their order, in the order you would reach for them.
 * Any that are missing are simply left out rather than leaving a blank line.
 */
function customerBlock(order) {
  const c = order.customer || {};
  const shipping = order.shipping_address || {};
  const billing = order.billing_address || {};

  const name =
    [c.first_name, c.last_name].filter(Boolean).join(' ') ||
    [shipping.first_name, shipping.last_name].filter(Boolean).join(' ') ||
    [billing.first_name, billing.last_name].filter(Boolean).join(' ') ||
    billing.name ||
    shipping.name ||
    null;

  const phone = c.phone || order.phone || shipping.phone || billing.phone || null;
  const email = order.email || order.contact_email || c.email || null;

  const lines = [name, phone, email].filter(Boolean);
  return lines.length ? lines.join('\n') : null;
}

/**
 * The full destination, laid out to be read and copied by whoever packs the
 * parcel. Only used for orders that are actually being posted.
 */
function shippingAddressBlock(order) {
  const addr = order.shipping_address || order.billing_address;
  if (!addr) return null;

  const name = [addr.first_name, addr.last_name].filter(Boolean).join(' ') || addr.name;
  const cityLine = [
    [addr.city, addr.province_code || addr.province].filter(Boolean).join(', '),
    addr.zip,
  ]
    .filter(Boolean)
    .join(' ');

  const lines = [
    name,
    addr.address1,
    addr.address2,
    cityLine,
    addr.country_code || addr.country,
  ].filter(Boolean);

  return lines.length ? lines.join('\n') : null;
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
    const customer = customerBlock(order);
    if (customer) {
      fields.push({ name: 'Customer', value: truncate(customer, LIMITS.fieldValue), inline: false });
    }
    // Only a shipment gets an address. An on-site order is already in the
    // customer's hands, so printing where they live is noise at best.
    if (fulfillment.type === SHIPPING) {
      const address = shippingAddressBlock(order);
      fields.push({
        name: 'Ship to',
        // A shipment with nowhere to send it cannot be packed. Say so loudly
        // rather than leaving the field out and letting it look complete.
        value: address
          ? truncate(address, LIMITS.fieldValue)
          : '⚠️ No address on this order — check it in Shopify',
        inline: false,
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
    // The badge leads the title: it is the largest text in the embed and the
    // first thing read, and it decides what happens next — an on-site order
    // needs nobody, a shipment needs someone to pack it.
    title: truncate(`${fulfillmentBadge(fulfillment.type)} · ${meta.verb} ${orderName}`.trim(), LIMITS.title),
    color: ALERT_TOPICS.has(topic)
      ? meta.color
      : FULFILLMENT_COLORS[fulfillment.type] ?? meta.color,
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
