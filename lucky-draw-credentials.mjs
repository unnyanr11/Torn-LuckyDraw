import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

function keyFromSecret(secret) {
  if (typeof secret !== 'string' || !/^[a-f0-9]{64}$/i.test(secret)) {
    throw new Error('LUCKY_DRAW_KEY_ENCRYPTION_SECRET must be 64 hexadecimal characters (32 bytes).');
  }
  return Buffer.from(secret, 'hex');
}

/** Authenticated encryption for host Torn keys; ciphertext is safe to persist in PostgreSQL. */
export function encryptTornKey(apiKey, secret) {
  if (typeof apiKey !== 'string' || !/^[A-Za-z0-9]{16}$/.test(apiKey)) {
    throw new Error('A valid Torn API key is required.');
  }
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', keyFromSecret(secret), nonce);
  const ciphertext = Buffer.concat([cipher.update(apiKey, 'utf8'), cipher.final()]);
  return ['v1', nonce.toString('base64url'), cipher.getAuthTag().toString('base64url'), ciphertext.toString('base64url')].join('.');
}

export function decryptTornKey(value, secret) {
  if (typeof value !== 'string') throw new Error('Stored Torn credential is invalid.');
  const [version, nonceText, tagText, ciphertextText, extra] = value.split('.');
  if (version !== 'v1' || !nonceText || !tagText || !ciphertextText || extra !== undefined) {
    throw new Error('Stored Torn credential has an unsupported format.');
  }
  const nonce = Buffer.from(nonceText, 'base64url');
  const tag = Buffer.from(tagText, 'base64url');
  const ciphertext = Buffer.from(ciphertextText, 'base64url');
  if (nonce.length !== 12 || tag.length !== 16 || ciphertext.length !== 16) {
    throw new Error('Stored Torn credential is malformed.');
  }
  const decipher = createDecipheriv('aes-256-gcm', keyFromSecret(secret), nonce);
  decipher.setAuthTag(tag);
  const apiKey = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  if (!/^[A-Za-z0-9]{16}$/.test(apiKey)) throw new Error('Stored Torn credential failed validation.');
  return apiKey;
}
