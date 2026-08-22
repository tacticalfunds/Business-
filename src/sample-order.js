/**
 * A realistic fake order, shared by `npm run send-test` and `/test_order`.
 *
 * Mirrors what Shopify actually sends — recipient name, both street lines,
 * postcode, phone, SKUs, product and variant ids — so a test exercises the
 * real rendering path rather than a thin stub.
 */
const SHIPPING_ADDRESS = {
  first_name: 'Test',
  last_name: 'Customer',
  address1: '2117 Guadalupe St',
  address2: 'Apt 4B',
  city: 'Austin',
  province_code: 'TX',
  province: 'Texas',
  zip: '78705',
  country_code: 'US',
  country: 'United States',
  phone: '+1-512-555-0142',
};

export function buildSampleOrder({ onSite = false, id, name } = {}) {
  // A distinct id per test order, so each gets its own reference code and
  // they do not collide with each other or with real orders.
  const orderId = id ?? 9_000_000_000_000 + Math.floor(Math.random() * 1_000_000);
  const orderNumber = name ?? `#TEST-${String(orderId).slice(-4)}`;

  return {
    id: orderId,
    name: orderNumber,
    order_number: Number(String(orderId).slice(-4)),
    created_at: new Date().toISOString(),
    currency: 'USD',
    total_price: '128.50',
    financial_status: 'paid',
    email: 'test.customer@example.com',
    phone: '+1-512-555-0142',
    note: 'Test order — not a real sale.',
    customer: {
      id: 987654321,
      first_name: 'Test',
      last_name: 'Customer',
      orders_count: 3,
      phone: '+1-512-555-0142',
    },
    discount_codes: [{ code: 'LAUNCH10' }],
    line_items: [
      { quantity: 2, title: 'Tactical Cap', variant_title: 'Black', sku: 'CAP-BLK',
        product_id: 7001, variant_id: 9001, vendor: 'Acme',
        price: '34.00', total_discount: '0.00', requires_shipping: true },
      { quantity: 1, title: 'Field Notebook', variant_title: null, sku: 'NB-A5',
        product_id: 7003, variant_id: 9004, vendor: 'Field Co',
        price: '60.50', total_discount: '0.00', requires_shipping: true },
    ],

    ...(onSite
      ? { source_name: 'pos', fulfillment_status: 'fulfilled' }
      : {
          source_name: 'shop_app',
          fulfillment_status: null,
          shipping_address: SHIPPING_ADDRESS,
          billing_address: SHIPPING_ADDRESS,
          shipping_lines: [{ title: 'Standard Shipping', code: 'Standard', price: '0.00' }],
        }),
  };
}
