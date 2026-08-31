import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export function secretStore(dataDir) {
  const keyPath = path.join(dataDir, '.token-key');
  let key;
  if (process.env.DASHBOARD_SECRET) key = crypto.createHash('sha256').update(process.env.DASHBOARD_SECRET).digest();
  else if (fs.existsSync(keyPath)) key = fs.readFileSync(keyPath);
  else {
    key = crypto.randomBytes(32);
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(keyPath, key, { mode: 0o600 });
  }
  return {
    encrypt(value) {
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
      const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64');
    },
    decrypt(value) {
      if (!value) return null;
      const bytes = Buffer.from(value, 'base64');
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
      decipher.setAuthTag(bytes.subarray(12, 28));
      return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8');
    }
  };
}
