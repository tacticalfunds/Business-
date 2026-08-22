/**
 * Tells apart the two kinds of order:
 *
 *   pickup   — the customer already has it, or is collecting it in person.
 *              Point-of-sale sales and local pickup. Nothing to post.
 *   shipping — it has to go out to an address.
 *
 * Shopify signals this differently depending on how the sale happened, so
 * several signals are checked in order of how trustworthy they are.
 *
 * When nothing is conclusive the answer is "shipping". The two mistakes are
 * not equal: calling a shipping order a pickup means nobody posts it and the
 * customer never receives anything, while calling a pickup a shipping order
 * is caught the moment someone looks for an address.
 */

export const PICKUP = 'pickup';
export const SHIPPING = 'shipping';
export const DIGITAL = 'digital';

const PICKUP_WORDS = /pick.?up|collect|in.?store|counter|will.?call/i;

/** Shopify's fulfillment-order delivery method types, when present. */
const METHOD_TYPES = {
  PICK_UP: PICKUP,
  RETAIL: PICKUP,
  SHIPPING: SHIPPING,
  LOCAL: SHIPPING, // local delivery still has to be taken to them
  NONE: DIGITAL,
};

function lineItems(order) {
  return Array.isArray(order.line_items) ? order.line_items : [];
}

function shippingLines(order) {
  return Array.isArray(order.shipping_lines) ? order.shipping_lines : [];
}

function hasRealAddress(order) {
  const address = order.shipping_address;
  if (!address) return false;
  // A shipping address with nothing to locate it by is not an address.
  return Boolean(address.address1 || address.zip || address.city);
}

/**
 * @param {object} order Shopify order payload
 * @returns {{type: string, label: string, reason: string}}
 */
export function classifyFulfillment(order = {}) {
  const items = lineItems(order);
  const lines = shippingLines(order);

  // 1. An explicit delivery method is the most reliable signal there is.
  const methods = (Array.isArray(order.fulfillment_orders) ? order.fulfillment_orders : [])
    .map((fo) => fo?.delivery_method?.method_type)
    .filter(Boolean);
  for (const method of methods) {
    const mapped = METHOD_TYPES[String(method).toUpperCase()];
    if (mapped === PICKUP) return decide(PICKUP, `delivery method ${method}`);
    if (mapped === SHIPPING) return decide(SHIPPING, `delivery method ${method}`);
  }

  // 2. A point-of-sale order was rung up in person and carried out.
  if (order.source_name === 'pos') return decide(PICKUP, 'point-of-sale order');

  // 3. A shipping line named "Pickup" is Shopify's local-pickup rate.
  const named = lines.find((line) => PICKUP_WORDS.test(`${line?.title || ''} ${line?.code || ''}`));
  if (named) return decide(PICKUP, `shipping line "${named.title || named.code}"`);

  // 4. Nothing physical to send.
  if (items.length && items.every((item) => item.requires_shipping === false)) {
    return decide(DIGITAL, 'no item requires shipping');
  }

  // 5. A real address plus a paid-for shipping rate is an ordinary delivery.
  if (hasRealAddress(order)) return decide(SHIPPING, 'has a shipping address');
  if (lines.length) return decide(SHIPPING, 'has a shipping rate');

  // 6. No address and no rate, on physical goods. Most likely collected in
  //    person, but say so rather than pretending to be certain.
  if (items.some((item) => item.requires_shipping !== false)) {
    return decide(SHIPPING, 'no address given — assuming shipping, please check');
  }

  return decide(SHIPPING, 'not determined — assuming shipping');
}

function decide(type, reason) {
  const label =
    type === PICKUP ? 'On site' :
    type === DIGITAL ? 'Nothing to ship' :
    'Shipping';
  return { type, label, reason };
}

/**
 * Leads the message title, so the first thing read is what has to happen.
 * Upper case because it is a category, not a sentence.
 */
export function fulfillmentBadge(type) {
  if (type === PICKUP) return '🏪 ON SITE';
  if (type === DIGITAL) return '💾 DIGITAL';
  return '📦 SHIPPING';
}
