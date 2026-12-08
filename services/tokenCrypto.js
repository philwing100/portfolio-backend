// AES-256-GCM encryption for Google OAuth tokens at rest (google_accounts table).
// Key: GOOGLE_TOKEN_KEY = 32 random bytes, base64 (e.g. `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`).
// Format: v1:<iv b64>:<auth tag b64>:<ciphertext b64>
const crypto = require('crypto');

function key() {
  const raw = process.env.GOOGLE_TOKEN_KEY;
  if (!raw) throw new Error('GOOGLE_TOKEN_KEY is not set');
  const buf = Buffer.from(raw, 'base64');
  if (buf.length !== 32) throw new Error('GOOGLE_TOKEN_KEY must be 32 bytes, base64-encoded');
  return buf;
}

function encrypt(plaintext) {
  if (plaintext == null) return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const data = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64'), cipher.getAuthTag().toString('base64'), data.toString('base64')].join(':');
}

function decrypt(payload) {
  if (!payload) return null;
  const [version, iv, tag, data] = String(payload).split(':');
  if (version !== 'v1') throw new Error('Unknown token encryption format');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key(), Buffer.from(iv, 'base64'));
  decipher.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()]).toString('utf8');
}

module.exports = { encrypt, decrypt };
