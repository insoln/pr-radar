import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

function loadOrCreateFileKey(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const keyPath = path.join(dataDir, '.token-key');
  try {
    const key = crypto.randomBytes(32);
    fs.writeFileSync(keyPath, key, { mode: 0o600, flag: 'wx' });
    return key;
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
    const key = fs.readFileSync(keyPath);
    if (key.length !== 32) throw new Error('Invalid token key length');
    return key;
  }
}

export function secretStore(dataDir, env = process.env) {
  const secret = env?.DASHBOARD_SECRET;
  const v2Key = secret ? crypto.scryptSync(secret, 'pr-radar:token-key:v2', 32, { N: 16384, r: 8, p: 1 }) : null;
  const legacyKey = secret ? crypto.createHash('sha256').update(secret).digest() : loadOrCreateFileKey(dataDir);
  const encryptKey = v2Key ?? legacyKey;

  return {
    encrypt(value) {
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', encryptKey, iv);
      const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
      return `${v2Key ? 'v2:' : ''}${Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64')}`;
    },
    decrypt(value) {
      if (!value) return null;
      if (typeof value !== 'string') throw new Error('Invalid encrypted payload');
      const isV2 = value.startsWith('v2:');
      if (isV2 && !v2Key) throw new Error('Cannot decrypt v2 payload without DASHBOARD_SECRET');
      const encoded = isV2 ? value.slice(3) : value;
      const bytes = Buffer.from(encoded, 'base64');
      if (bytes.length < 28 || bytes.toString('base64') !== encoded) throw new Error('Invalid encrypted payload');
      const decipher = crypto.createDecipheriv('aes-256-gcm', isV2 ? v2Key : legacyKey, bytes.subarray(0, 12));
      decipher.setAuthTag(bytes.subarray(12, 28));
      return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8');
    }
  };
}
