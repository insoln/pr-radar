import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { openDb } from '../src/db.js';

function createTempDb(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-radar-db-'));
  const filename = path.join(dir, 'dashboard.sqlite');
  const db = openDb(filename);
  t.after(() => {
    try { db.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { db, filename };
}

test('openDb enables WAL mode and foreign_keys pragma', t => {
  const { filename } = createTempDb(t);
  const raw = new Database(filename);
  t.after(() => raw.close());

  assert.equal(raw.pragma('journal_mode', { simple: true }), 'wal');
  const fkList = raw.pragma('foreign_key_list(pull_requests)');
  assert.equal(fkList.length, 1);
  assert.equal(fkList[0].table, 'repositories');
  assert.equal(fkList[0].from, 'repo');
  assert.equal(fkList[0].to, 'name_with_owner');
  assert.equal(fkList[0].on_delete, 'CASCADE');

  // Verify foreign key constraint is enforced when foreign_keys = ON
  raw.pragma('foreign_keys = ON');
  assert.throws(
    () => raw.prepare('INSERT INTO pull_requests(repo, number, payload) VALUES(?, ?, ?)').run('missing/repo', 1, '{}'),
    /FOREIGN KEY constraint failed/
  );
});

test('settings CRUD supports missing keys, insert, and upsert', t => {
  const { db } = createTempDb(t);
  assert.equal(db.getSetting('missing'), null);
  db.setSetting('viewer_login', 'alice');
  assert.equal(db.getSetting('viewer_login'), 'alice');
  db.setSetting('viewer_login', 'bob');
  assert.equal(db.getSetting('viewer_login'), 'bob');
});

test('deduplicates repositories case-insensitively and removes repo with its PRs', t => {
  const { db } = createTempDb(t);

  db.addRepo('Org/Repo');
  db.addRepo('org/repo');
  db.addRepo('ORG/REPO');
  db.addRepo('alpha/beta');

  assert.deepEqual(db.repos(), ['alpha/beta', 'Org/Repo']);
  assert.equal(db.hasRepo('Org/Repo'), true);
  assert.equal(db.hasRepo('org/repo'), true);
  assert.equal(db.hasRepo('unknown/repo'), false);

  assert.equal(db.replacePrs('org/repo', [{ number: 12, title: 'Fix' }, { number: 34, title: 'Feat' }]), true);
  assert.deepEqual(
    db.allPrs().map(p => ({ repo: p.repo, number: p.number, title: p.title })),
    [
      { repo: 'Org/Repo', number: 34, title: 'Feat' },
      { repo: 'Org/Repo', number: 12, title: 'Fix' }
    ]
  );

  db.removeRepo('ORG/repo');
  assert.deepEqual(db.repos(), ['alpha/beta']);
  assert.equal(db.hasRepo('Org/Repo'), false);
  assert.deepEqual(db.allPrs(), []);
});

test('replacePrs ignores deleted or unknown repositories without creating orphan rows', t => {
  const { db } = createTempDb(t);

  db.addRepo('acme/widget');
  assert.equal(db.replacePrs('acme/widget', [{ number: 1, title: 'Initial' }]), true);
  assert.equal(db.allPrs().length, 1);

  db.removeRepo('acme/widget');
  // Simulate an in-flight refresh attempting to write PRs after repo deletion
  assert.equal(db.replacePrs('acme/widget', [{ number: 2, title: 'Stale write' }]), false);
  assert.equal(db.replacePrs('never/existed', [{ number: 3, title: 'Ghost' }]), false);
  assert.deepEqual(db.allPrs(), []);
});

test('ping succeeds while open and throws after close', t => {
  const { db } = createTempDb(t);
  assert.equal(db.ping(), true);
  db.close();
  assert.throws(() => db.ping());
});

test('openDb works seamlessly with existing databases lacking pull_requests foreign key', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-radar-legacy-db-'));
  const filename = path.join(dir, 'dashboard.sqlite');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const legacy = new Database(filename);
  legacy.exec(`
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE repositories (name_with_owner TEXT PRIMARY KEY, added_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE pull_requests (repo TEXT NOT NULL, number INTEGER NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(repo, number));
  `);
  legacy.prepare('INSERT INTO repositories(name_with_owner) VALUES(?)').run('Org/Legacy');
  legacy.prepare('INSERT INTO pull_requests(repo, number, payload) VALUES(?, ?, ?)').run('Org/Legacy', 5, JSON.stringify({ number: 5, title: 'Old PR' }));
  legacy.close();

  const db = openDb(filename);
  t.after(() => db.close());

  assert.equal(db.hasRepo('org/legacy'), true);
  db.removeRepo('org/legacy');
  assert.deepEqual(db.repos(), []);
  assert.deepEqual(db.allPrs(), []);
  assert.equal(db.replacePrs('Org/Legacy', [{ number: 6, title: 'Stale' }]), false);
  assert.deepEqual(db.allPrs(), []);
});
