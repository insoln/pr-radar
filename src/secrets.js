import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const IV_LENGTH = 12;
const TAG_LENGTH = 16;
const MIN_CIPHERTEXT_BYTES = IV_LENGTH + TAG_LENGTH;
const V2_PREFIX = 'v2:';
const SCRYPT_SALT = 'pr-radar:token-key:v2';

function loadOrCreateFileKey(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const keyPath = path.join(dataDir, '.token-key');
  try {
    const generated = crypto.randomBytes(32);
    fs.writeFileSync(keyPath, generated, { mode: 0o600, flag: 'wx' });
    return generated;
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
    const existing = fs.readFileSync(keyPath);
    if (existing.length !== 32) throw new Error('Invalid token key length');
    return existing;
  }
}

function decodePayload(encoded) {
  if (!encoded || encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
    throw new Error('Invalid encrypted payload');
  }
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.length < MIN_CIPHERTEXT_BYTES) {
    throw new Error('Invalid encrypted payload');
  }
  return bytes;
}

function decryptBytes(bytes, key) {
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, bytes.subarray(0, IV_LENGTH));
  decipher.setAuthTag(bytes.subarray(IV_LENGTH, MIN_CIPHERTEXT_BYTES));
  return Buffer.concat([decipher.update(bytes.subarray(MIN_CIPHERTEXT_BYTES)), decipher.final()]).toString('utf8');
}

export function secretStore(dataDir, env = process.env) {
  const dashboardSecret = env?.DASHBOARD_SECRET;
  let encryptKey;
  let legacyKey;
  let v2Key = null;
  let prefix = '';

  if (dashboardSecret) {
    v2Key = crypto.scryptSync(dashboardSecret, SCRYPT_SALT, 32);
    legacyKey = crypto.createHash('sha256').update(dashboardSecret).digest();
    encryptKey = v2Key;
    prefix = V2_PREFIX;
  } else {
    encryptKey = loadOrCreateFileKey(dataDir);
    legacyKey = encryptKey;
  }

  return {
    encrypt(value) {
      const iv = crypto.randomBytes(IV_LENGTH);
      const cipher = crypto.createCipheriv('aes-256-gcm', encryptKey, iv);
      const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
      return `${prefix}${Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64')}`;
    },
    decrypt(value) {
      if (!value) return null;
      if (typeof value !== 'string') throw new Error('Invalid encrypted payload');
      if (value.startsWith(V2_PREFIX)) {
        if (!v2Key) throw new Error('Cannot decrypt v2 payload without DASHBOARD_SECRET');
        return decryptBytes(decodePayload(value.slice(V2_PREFIX.length)), v2Key);
      }
      return decryptBytes(decodePayload(value), legacyKey);
    }
  };
}
