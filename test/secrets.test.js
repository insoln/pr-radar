import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { secretStore } from '../src/secrets.js';

const makeTempDir = t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-radar-secrets-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

function encryptLegacyV1(secret, plaintext) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', crypto.createHash('sha256').update(secret).digest(), iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64');
}

test('creates dataDir (0o700) and .token-key (0o600) atomically and round-trips file-key secrets', t => {
  const dataDir = path.join(makeTempDir(t), 'data');
  const keyPath = path.join(dataDir, '.token-key');
  const store1 = secretStore(dataDir, {});
  const keyBytes = fs.readFileSync(keyPath);
  assert.equal(keyBytes.length, 32);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(dataDir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(keyPath).mode & 0o777, 0o600);
  }
  const encrypted = store1.encrypt('ghp_file_key_token');
  assert.equal(encrypted.startsWith('v2:'), false);
  assert.equal(store1.decrypt(encrypted), 'ghp_file_key_token');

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
  const legacy = encryptLegacyV1(secret, 'ghp_legacy_v1_token');
  assert.equal(encryptedV2.startsWith('v2:'), true);
  assert.equal(store.decrypt(encryptedV2), 'ghp_modern_token');
  assert.equal(store.decrypt(legacy), 'ghp_legacy_v1_token');

  const prev = process.env.DASHBOARD_SECRET;
  t.after(() => (prev === undefined ? delete process.env.DASHBOARD_SECRET : (process.env.DASHBOARD_SECRET = prev)));
  process.env.DASHBOARD_SECRET = secret;
  const envStore = secretStore(dataDir);
  assert.equal(envStore.decrypt(encryptedV2), 'ghp_modern_token');
  assert.equal(envStore.decrypt(legacy), 'ghp_legacy_v1_token');

  const wrong = secretStore(dataDir, { DASHBOARD_SECRET: 'wrong-secret' });
  assert.throws(() => wrong.decrypt(encryptedV2));
  assert.throws(() => wrong.decrypt(legacy));
  assert.throws(() => secretStore(makeTempDir(t), {}).decrypt(encryptedV2), /v2/);
});

test('rejects tampered ciphertexts/tags and malformed payloads', t => {
  const fileStore = secretStore(makeTempDir(t), {}), v2Store = secretStore(makeTempDir(t), { DASHBOARD_SECRET: 'tamper-secret' });
  const bad = [Buffer.alloc(27, 1).toString('base64'), Buffer.alloc(12).toString('base64'), 'not-valid-base64!!!', 'abc', Buffer.alloc(28, 0).toString('base64').replace(/A==$/, 'B==')];
  for (const [label, store, prefix] of [['file-key', fileStore, ''], ['v2-scrypt', v2Store, 'v2:']]) {
    const raw = Buffer.from(store.encrypt('ghp_sensitive_value').slice(prefix.length), 'base64');
    for (const offset of [12, 28]) {
      const tampered = Buffer.from(raw); tampered[offset] ^= 0xff;
      assert.throws(() => store.decrypt(`${prefix}${tampered.toString('base64')}`), `${label}@${offset}`);
    }
    for (const payload of bad) assert.throws(() => store.decrypt(`${prefix}${payload}`), /Invalid encrypted payload/);
  }
  for (const [store, value] of [[v2Store, 'v2:'], [fileStore, 12345]]) assert.throws(() => store.decrypt(value), /Invalid encrypted payload/);
});
