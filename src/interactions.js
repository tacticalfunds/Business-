import crypto from 'node:crypto';

/**
 * Discord signs every interaction with Ed25519 over (timestamp + raw body).
 * Verification is mandatory: Discord deliberately sends invalid signatures
 * when you register an endpoint and refuses to enable it unless those get a
 * 401. It also means only Discord can invoke these commands.
 */
const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

export function publicKeyFromHex(hex) {
  const raw = Buffer.from(hex, 'hex');
  if (raw.length !== 32) {
    throw new Error(`DISCORD_PUBLIC_KEY must be 64 hex characters, got ${hex.length}`);
  }
  return crypto.createPublicKey({
    key: Buffer.concat([SPKI_PREFIX, raw]),
    format: 'der',
    type: 'spki',
  });
}

export function verifyInteractionSignature(rawBody, signatureHex, timestamp, publicKey) {
  if (!signatureHex || !timestamp) return false;
  let signature;
  try {
    signature = Buffer.from(signatureHex, 'hex');
  } catch {
    return false;
  }
  if (signature.length !== 64) return false;

  try {
    return crypto.verify(
      null,
      Buffer.concat([Buffer.from(timestamp, 'utf8'), rawBody]),
      publicKey,
      signature
    );
  } catch {
    return false;
  }
}

/** Interaction payload types Discord sends. */
export const INTERACTION = { PING: 1, COMMAND: 2 };

/** Response types we use. */
export const RESPONSE = {
  PONG: 1,
  MESSAGE: 4,
  DEFERRED: 5, // "thinking…", buys 15 minutes instead of 3 seconds
};

export const EPHEMERAL = 64; // Only the person who ran the command sees it.

/** Pulls named options out of a command interaction. */
export function optionsOf(interaction) {
  const options = interaction.data?.options || [];
  return Object.fromEntries(options.map((option) => [option.name, option.value]));
}

/** Who ran the command — works in both servers and DMs. */
export function invokerOf(interaction) {
  const user = interaction.member?.user || interaction.user;
  if (!user) return { id: null, name: 'unknown' };
  return { id: user.id, name: user.global_name || user.username || user.id };
}

const API = 'https://discord.com/api/v10';

/**
 * Sends the real answer after a deferred response. Discord gives 3 seconds to
 * acknowledge and 15 minutes to follow up, so anything touching the database
 * defers first and lands here.
 */
export async function followUp(applicationId, token, message, { fetchImpl = fetch } = {}) {
  const response = await fetchImpl(`${API}/webhooks/${applicationId}/${token}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(message),
  });
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(`follow-up failed ${response.status}: ${body.slice(0, 300)}`);
  }
}

/** Follow-up carrying a file attachment, for /export. */
export async function followUpWithFile(
  applicationId,
  token,
  message,
  file,
  { fetchImpl = fetch } = {}
) {
  const form = new FormData();
  form.append('payload_json', JSON.stringify(message));
  form.append('files[0]', new Blob([file.content], { type: file.contentType }), file.filename);

  const response = await fetchImpl(`${API}/webhooks/${applicationId}/${token}`, {
    method: 'POST',
    body: form, // fetch sets the multipart boundary itself
  });
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(`file follow-up failed ${response.status}: ${body.slice(0, 300)}`);
  }
}
