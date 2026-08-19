/**
 * Order reference codes in the format [letter][digit][digit][letter][letter],
 * e.g. A36CF.
 *
 *   26 x 10 x 10 x 26 x 26 = 1,757,600 possible codes.
 *
 * Codes are NOT random. Picking randomly out of 1.76M looks safe and is not:
 * by the birthday paradox there is a 1% chance of a duplicate after 189 orders
 * and a 50% chance by 1,561. Instead each code is a bijective function of the
 * Shopify order id, so two different orders cannot collide until the space
 * genuinely wraps at 1,757,600.
 *
 * The id is multiplied by a constant coprime to the modulus before encoding.
 * That keeps the mapping one-to-one while stopping consecutive orders from
 * producing visibly consecutive codes, which would otherwise leak order volume
 * to anyone who saw two of them.
 */
export const ALPHABET_SIZE = 26;
export const TOTAL_CODES = 26 * 10 * 10 * 26 * 26; // 1,757,600

// Coprime to 1,757,600 = 2^5 x 5^2 x 13^3 (not divisible by 2, 5 or 13),
// so multiplication modulo TOTAL_CODES is a bijection.
export const SCRAMBLE = 999983;

const PLACES = { letter1: 67600, digit1: 6760, digit2: 676, letter2: 26, letter3: 1 };
const LETTER = (n) => String.fromCharCode(65 + n);

/** @param {number|bigint|string} orderId @returns {string|null} */
export function referenceFor(orderId) {
  if (orderId === null || orderId === undefined || orderId === '') return null;
  const id = BigInt(orderId);
  const modulus = BigInt(TOTAL_CODES);
  // Modulo twice so negative ids cannot produce a negative index.
  const n = Number(((id % modulus) * BigInt(SCRAMBLE) % modulus + modulus) % modulus);

  return (
    LETTER(Math.floor(n / PLACES.letter1) % 26) +
    String(Math.floor(n / PLACES.digit1) % 10) +
    String(Math.floor(n / PLACES.digit2) % 10) +
    LETTER(Math.floor(n / PLACES.letter2) % 26) +
    LETTER(n % 26)
  );
}

export const REFERENCE_PATTERN = /^[A-Z]\d\d[A-Z]{2}$/;

/** True if the text is a well-formed reference code. */
export function isReference(text) {
  return REFERENCE_PATTERN.test(String(text || '').trim().toUpperCase());
}
