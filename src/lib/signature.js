import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Verify GitHub's webhook signature.
 *
 * GitHub signs the raw request body with the webhook secret using HMAC-SHA256 and sends the
 * result in the `X-Hub-Signature-256` header as `sha256=<hex>`. Forge web triggers are public
 * URLs, so this check is the only thing stopping anyone on the internet from creating tickets.
 *
 * @param {string} rawBody   The exact request body string (do not re-serialise parsed JSON).
 * @param {string} header    Value of the X-Hub-Signature-256 header.
 * @param {string} secret    The webhook secret configured in GitHub and in `forge variables`.
 * @returns {boolean}
 */
export const verifyGithubSignature = (rawBody, header, secret) => {
  if (!rawBody || !header || !secret || !header.startsWith('sha256=')) return false;

  const expected = Buffer.from(
    'sha256=' + createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex'),
    'utf8'
  );
  const received = Buffer.from(header, 'utf8');

  // timingSafeEqual throws on length mismatch, so check length first.
  return expected.length === received.length && timingSafeEqual(expected, received);
};

/**
 * Forge passes headers as `{ name: [values] }` and header names keep the caller's casing,
 * so look them up case-insensitively.
 */
export const getHeader = (headers = {}, name) => {
  const match = Object.keys(headers).find((key) => key.toLowerCase() === name.toLowerCase());
  return match ? headers[match]?.[0] : undefined;
};
