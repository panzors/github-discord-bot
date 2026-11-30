'use strict';

const crypto = require('crypto');

// Discord interaction types and response types we care about.
// https://discord.com/developers/docs/interactions/receiving-and-responding
const InteractionType = {
  PING: 1,
  APPLICATION_COMMAND: 2,
  APPLICATION_COMMAND_AUTOCOMPLETE: 4,
};

const InteractionResponseType = {
  PONG: 1,
  CHANNEL_MESSAGE_WITH_SOURCE: 4,
  // Acknowledge now and edit the message later via the follow-up webhook. Lets
  // us reply within Discord's 3s window while slower work runs out of band.
  DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE: 5,
  APPLICATION_COMMAND_AUTOCOMPLETE_RESULT: 8,
};

// Message flag to make a response visible only to the invoking user.
const MessageFlags = {
  EPHEMERAL: 64,
};

// DER SubjectPublicKeyInfo prefix for a 32-byte raw Ed25519 public key. Prepending
// this lets Node's crypto build a public key from the raw hex Discord provides.
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

function buildEd25519PublicKey(publicKeyHex) {
  return crypto.createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(publicKeyHex, 'hex')]),
    format: 'der',
    type: 'spki',
  });
}

/**
 * Verifies an incoming Discord interaction request signature.
 *
 * Discord signs `timestamp + rawBody` with Ed25519. Verification must use the
 * exact raw request body (not re-serialized JSON).
 *
 * @param {object} options
 * @param {string} options.publicKey - The application's public key (hex), from the Discord Developer Portal.
 * @param {string} options.signature - The `X-Signature-Ed25519` header value.
 * @param {string} options.timestamp - The `X-Signature-Timestamp` header value.
 * @param {string} options.rawBody - The exact raw request body.
 * @returns {boolean} True if the signature is valid.
 * @throws {Error} If the public key is missing.
 */
function verifyDiscordRequest({ publicKey, signature, timestamp, rawBody }) {
  if (!publicKey) {
    throw new Error('Missing Discord public key. Set the DISCORD_PUBLIC_KEY setting.');
  }
  if (!signature || !timestamp) {
    return false;
  }

  try {
    return crypto.verify(
      null,
      Buffer.from(timestamp + rawBody),
      buildEd25519PublicKey(publicKey),
      Buffer.from(signature, 'hex')
    );
  } catch {
    return false;
  }
}

/**
 * True if the invoking guild member holds at least one of the allowed role IDs.
 * Fails closed: no allowed roles configured, or no guild member (e.g. a DM), means denied.
 * `member.roles` comes from the signed payload, so it can be trusted once the signature is verified.
 *
 * @param {object} interaction - The parsed Discord interaction.
 * @param {string} [allowedRoleIds] - Comma-separated role IDs (DISCORD_ALLOWED_ROLE_IDS).
 * @returns {boolean}
 */
function isAuthorized(interaction, allowedRoleIds) {
  const allowed = (allowedRoleIds ?? '').split(',').map(r => r.trim()).filter(Boolean);
  const roles = interaction?.member?.roles ?? [];
  return allowed.some(r => roles.includes(r));
}

module.exports = {
  isAuthorized,
  InteractionType,
  InteractionResponseType,
  MessageFlags,
  verifyDiscordRequest,
};
