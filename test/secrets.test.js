import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { secretStore } from '../src/secrets.js';

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-radar-secrets-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function encryptLegacyV1(secret, plaintext) {
  const key = crypto.createHash('sha256').update(secret).digest();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64');
}

test('creates dataDir (0o700) and .token-key (0o600) atomically and round-trips file-key secrets', t => {
  const parent = makeTempDir(t);
  const dataDir = path.join(parent, 'data');
  const store1 = secretStore(dataDir, {});
  const keyPath = path.join(dataDir, '.token-key');

  assert.equal(fs.existsSync(keyPath), true);
  assert.equal(fs.readFileSync(keyPath).length, 32);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(dataDir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(keyPath).mode & 0o777, 0o600);
  }

  const keyBytes = fs.readFileSync(keyPath);
  const encrypted = store1.encrypt('ghp_file_key_token');
  assert.equal(encrypted.startsWith('v2:'), false);
  assert.equal(store1.decrypt(encrypted), 'ghp_file_key_token');

  // Re-opening reuses the existing key file without overwriting it
  const store2 = secretStore(dataDir, {});
  assert.deepEqual(fs.readFileSync(keyPath), keyBytes);
  assert.equal(store2.decrypt(encrypted), 'ghp_file_key_token');
  assert.equal(store2.decrypt(null), null);
  assert.equal(store2.decrypt(''), null);
});

test('uses v2 scrypt key for DASHBOARD_SECRET and decrypts legacy v1 SHA-256 ciphertexts', t => {
  const dataDir = path.join(makeTempDir(t), 'unused-dir');
  const secret = 'correct-horse-battery-staple';
  const store = secretStore(dataDir, { DASHBOARD_SECRET: secret });

  assert.equal(fs.existsSync(path.join(dataDir, '.token-key')), false);

  const encryptedV2 = store.encrypt('ghp_modern_token');
  assert.equal(encryptedV2.startsWith('v2:'), true);
  assert.equal(store.decrypt(encryptedV2), 'ghp_modern_token');

  // Legacy unprefixed SHA-256 ciphertext remains decryptable
  const legacyCiphertext = encryptLegacyV1(secret, 'ghp_legacy_v1_token');
  assert.equal(legacyCiphertext.startsWith('v2:'), false);
  assert.equal(store.decrypt(legacyCiphertext), 'ghp_legacy_v1_token');

  // Backward-compatible 1-arg signature reads process.env.DASHBOARD_SECRET
  const prevSecret = process.env.DASHBOARD_SECRET;
  t.after(() => {
    if (prevSecret === undefined) delete process.env.DASHBOARD_SECRET;
    else process.env.DASHBOARD_SECRET = prevSecret;
  });
  process.env.DASHBOARD_SECRET = secret;
  const envStore = secretStore(dataDir);
  assert.equal(envStore.decrypt(encryptedV2), 'ghp_modern_token');
  assert.equal(envStore.decrypt(legacyCiphertext), 'ghp_legacy_v1_token');

  // Wrong secret cannot decrypt either v2 or v1
  const wrongStore = secretStore(dataDir, { DASHBOARD_SECRET: 'wrong-secret' });
  assert.throws(() => wrongStore.decrypt(encryptedV2));
  assert.throws(() => wrongStore.decrypt(legacyCiphertext));

  // File-key store rejects v2 payloads explicitly
  const fileStore = secretStore(makeTempDir(t), {});
  assert.throws(() => fileStore.decrypt(encryptedV2), /v2/);
});

test('rejects tampered ciphertext, tampered authTag, short payloads, and invalid base64', t => {
  const fileStore = secretStore(makeTempDir(t), {});
  const v2Store = secretStore(makeTempDir(t), { DASHBOARD_SECRET: 'tamper-secret' });

  for (const [label, store, prefix] of [
    ['file-key', fileStore, ''],
    ['v2-scrypt', v2Store, 'v2:']
  ]) {
    const encrypted = store.encrypt('ghp_sensitive_value');
    const raw = Buffer.from(encrypted.slice(prefix.length), 'base64');

    // Tamper with auth tag (bytes 12..27)
    const badTag = Buffer.from(raw);
    badTag[12] ^= 0xff;
    assert.throws(() => store.decrypt(`${prefix}${badTag.toString('base64')}`), `${label}: tampered authTag`);

    // Tamper with ciphertext (bytes 28+)
    const badCipher = Buffer.from(raw);
    badCipher[28] ^= 0xff;
    assert.throws(() => store.decrypt(`${prefix}${badCipher.toString('base64')}`), `${label}: tampered ciphertext`);

    // Short payloads (< 28 bytes: IV 12 + AuthTag 16)
    const tooShort = Buffer.alloc(27, 1).toString('base64');
    assert.throws(() => store.decrypt(`${prefix}${tooShort}`), /Invalid encrypted payload/);
    assert.throws(() => store.decrypt(`${prefix}${Buffer.alloc(12).toString('base64')}`), /Invalid encrypted payload/);

    // Invalid base64 / malformed strings
    assert.throws(() => store.decrypt(`${prefix}not-valid-base64!!!`), /Invalid encrypted payload/);
    assert.throws(() => store.decrypt(`${prefix}abc`), /Invalid encrypted payload/);
  }

  assert.throws(() => v2Store.decrypt('v2:'), /Invalid encrypted payload/);
  assert.throws(() => fileStore.decrypt(12345), /Invalid encrypted payload/);
});
