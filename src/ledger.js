import { formatMoney, truncate } from './format.js';
import { escapeCell } from './csv.js';
import { classifyFulfillment } from './fulfillment.js';

/**
 * Flattens orders into one record per line item — the granularity that
 * answers "what was bought, by whom, for how much".
 *
 * An order with three products becomes three rows sharing an order number and
 * customer, each carrying its own product, SKU, quantity and price.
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

const REDACTED = '[redacted]';

function money(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number.toFixed(2) : '';
}

function customerOf(order, redact) {
  const c = order.customer || {};
  const address = order.shipping_address || order.billing_address || {};

  if (redact) {
    return {
      customer_name: REDACTED,
      customer_email: REDACTED,
      customer_phone: '',
      customer_id: c.id ?? '',
      // Region is kept: useful for reporting, not personally identifying.
      ship_city: '',
      ship_province: address.province_code || address.province || '',
      ship_country: address.country_code || address.country || '',
    };
  }

  const name =
    [c.first_name, c.last_name].filter(Boolean).join(' ') ||
    [address.first_name, address.last_name].filter(Boolean).join(' ') ||
    '';

  return {
    customer_name: name,
    customer_email: order.email || order.contact_email || c.email || '',
    customer_phone: c.phone || address.phone || order.phone || '',
    customer_id: c.id ?? '',
    ship_city: address.city || '',
    ship_province: address.province_code || address.province || '',
    ship_country: address.country_code || address.country || '',
  };
}

/** @returns {object[]} one record per line item */
export function ledgerRows(row, { redact = false } = {}) {
  const order = row.payload || {};
  const items = Array.isArray(order.line_items) ? order.line_items : [];
  const customer = customerOf(order, redact);
  const currency = order.currency || row.currency || '';

  const shared = {
    received_at: row.received_at instanceof Date ? row.received_at.toISOString() : row.received_at,
    order_created_at: order.created_at || order.processed_at || '',
    order_number: row.order_name || '',
    reference: row.reference_code || '',
    order_id: row.order_id ?? '',
    topic: row.topic || '',
    shop: row.shop_domain || '',
    channel: SOURCE_LABELS[order.source_name] || order.source_name || '',
    financial_status: order.financial_status || '',
    fulfillment_status: order.fulfillment_status || 'unfulfilled',
    // pickup / shipping / digital — prefer what was stored at receipt time,
    // falling back to classifying the payload for older rows.
    fulfillment_type: row.fulfillment_type || classifyFulfillment(order).type,
    ...customer,
    order_total: money(order.total_price ?? row.total_price),
    currency,
  };

  if (!items.length) {
    // Still emit a row: an order with no line items is rare but must not
    // silently vanish from a ledger that claims to be complete.
    return [{
      ...shared,
      product: '', variant: '', sku: '', product_id: '', variant_id: '',
      vendor: '', quantity: '', unit_price: '', line_discount: '', line_total: '',
    }];
  }

  return items.map((item) => {
    const quantity = Number(item.quantity) || 0;
    const unitPrice = Number(item.price) || 0;
    const discount = Number(item.total_discount) || 0;
    return {
      ...shared,
      product: item.title || '',
      variant: item.variant_title || '',
      sku: item.sku || '',
      product_id: item.product_id ?? '',
      variant_id: item.variant_id ?? '',
      vendor: item.vendor || '',
      quantity: String(quantity),
      unit_price: money(unitPrice),
      line_discount: money(discount),
      line_total: money(quantity * unitPrice - discount),
    };
  });
}

export const LEDGER_COLUMNS = [
  'received_at', 'order_created_at', 'order_number', 'reference', 'order_id',
  'topic', 'shop', 'channel', 'financial_status', 'fulfillment_status', 'fulfillment_type',
  'customer_name', 'customer_email', 'customer_phone', 'customer_id',
  'ship_city', 'ship_province', 'ship_country',
  'product', 'variant', 'sku', 'product_id', 'variant_id', 'vendor',
  'quantity', 'unit_price', 'line_discount', 'line_total',
  'order_total', 'currency',
];

export function csvHeader() {
  return `${LEDGER_COLUMNS.join(',')}\r\n`;
}

export function csvRow(record) {
  return `${LEDGER_COLUMNS.map((column) => escapeCell(record[column])).join(',')}\r\n`;
}

/* ── Human-readable ledger ─────────────────────────────────────────────── */

const pad = (text, width) => truncate(String(text ?? ''), width).padEnd(width);
const padStart = (text, width) => truncate(String(text ?? ''), width).padStart(width);
const RULE = '─'.repeat(100);
const HEAVY = '═'.repeat(100);

export function textHeader({ shop, window, generatedAt }) {
  return [
    HEAVY,
    ' TRANSACTION LEDGER',
    HEAVY,
    ` Store      ${shop || '(not set)'}`,
    ` Window     ${window}`,
    ` Generated  ${generatedAt}`,
    '',
    ' Every recorded order, one block each, with its line items.',
    ' Orders logged under both orders/create and orders/paid appear once.',
    '',
    '',
  ].join('\n');
}

/** One order block: who, where, and what they bought. */
export function textBlock(row, { redact = false } = {}) {
  const records = ledgerRows(row, { redact });
  const first = records[0];
  const currency = first.currency;

  const lines = [
    RULE,
    ` ${pad(first.order_number || '(no number)', 12)}Ref ${pad(first.reference || '—', 8)}` +
      `${pad(String(first.received_at).replace('T', ' ').slice(0, 19) + ' UTC', 26)}${first.topic}`,
    RULE,
  ];

  const who = first.customer_name || '(no name)';
  const email = first.customer_email ? ` <${first.customer_email}>` : '';
  lines.push(` Customer   ${who}${email}`);
  if (first.customer_phone) lines.push(` Phone      ${first.customer_phone}`);

  const where = [first.ship_city, first.ship_province, first.ship_country].filter(Boolean).join(', ');
  if (where) lines.push(` Location   ${where}`);
  if (first.channel) lines.push(` Channel    ${first.channel}`);
  lines.push(` Status     ${first.financial_status || 'unknown'} / ${first.fulfillment_status}`);
  lines.push(` Type       ${first.fulfillment_type === 'pickup' ? 'PICKED UP IN PERSON' : first.fulfillment_type === 'digital' ? 'NOTHING TO SHIP' : 'NEEDS SHIPPING'}`);
  lines.push('');

  lines.push(
    ` ${padStart('QTY', 4)}  ${pad('PRODUCT', 34)}${pad('SKU', 14)}${pad('VENDOR', 14)}` +
      `${padStart('UNIT', 10)}${padStart('DISC', 9)}${padStart('TOTAL', 11)}`
  );

  for (const record of records) {
    const title = [record.product, record.variant].filter(Boolean).join(' – ');
    lines.push(
      ` ${padStart(record.quantity, 4)}  ${pad(title, 34)}${pad(record.sku || '—', 14)}` +
        `${pad(record.vendor || '—', 14)}${padStart(record.unit_price, 10)}` +
        `${padStart(record.line_discount, 9)}${padStart(record.line_total, 11)}`
    );
  }

  lines.push(
    ` ${' '.repeat(4)}  ${' '.repeat(34 + 14 + 14)}${padStart('ORDER TOTAL', 19)}` +
      `${padStart(`${first.order_total} ${currency}`.trim(), 11)}`
  );
  lines.push('');
  lines.push('');

  return lines.join('\n');
}

export function textFooter({ orders, items, revenue, currency }) {
  return [
    HEAVY,
    ' SUMMARY',
    HEAVY,
    ` Orders      ${orders}`,
    ` Line items  ${items}`,
    ` Revenue     ${formatMoney(revenue, currency) ?? revenue.toFixed(2)}`,
    HEAVY,
    '',
  ].join('\n');
}
