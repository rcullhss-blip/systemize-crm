const crypto = require('crypto');

const ALGORITHM = 'aes-256-cbc';
const IV_LENGTH = 16;

function getKey(envVar) {
  const key = process.env[envVar];
  if (!key || key.length !== 64) {
    throw new Error(`${envVar} must be a 64-character hex string (32 bytes)`);
  }
  return Buffer.from(key, 'hex');
}

function encrypt(text, envVar = 'FIELD_ENCRYPTION_KEY') {
  if (!text) return null;
  const key = getKey(envVar);
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  const encrypted = Buffer.concat([cipher.update(String(text), 'utf8'), cipher.final()]);
  return iv.toString('hex') + ':' + encrypted.toString('hex');
}

function decrypt(encryptedText, envVar = 'FIELD_ENCRYPTION_KEY') {
  if (!encryptedText) return null;
  const key = getKey(envVar);
  const [ivHex, encHex] = encryptedText.split(':');
  if (!ivHex || !encHex) throw new Error('Invalid encrypted value format');
  const iv = Buffer.from(ivHex, 'hex');
  const encrypted = Buffer.from(encHex, 'hex');
  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
  const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]);
  return decrypted.toString('utf8');
}

function encryptFirmKey(apiKey) {
  return encrypt(apiKey, 'FIRM_API_KEY_ENCRYPTION_KEY');
}

function decryptFirmKey(encryptedKey) {
  return decrypt(encryptedKey, 'FIRM_API_KEY_ENCRYPTION_KEY');
}

module.exports = { encrypt, decrypt, encryptFirmKey, decryptFirmKey };
