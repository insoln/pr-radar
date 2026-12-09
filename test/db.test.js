import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { openDb } from '../src/db.js';

function tempDbPath(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-radar-db-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'dashboard.sqlite');
}

test('openDb enables WAL/FK constraints, supports settings CRUD, and reports ping status', t => {
  const filename = tempDbPath(t);
  const db = openDb(filename);
  const raw = new Database(filename);
  t.after(() => { raw.close(); try { db.close(); } catch {} });

  assert.equal(raw.pragma('journal_mode', { simple: true }), 'wal');
  const [fk] = raw.pragma('foreign_key_list(pull_requests)');
  assert.deepEqual({ table: fk.table, from: fk.from, to: fk.to, on_delete: fk.on_delete }, {
    table: 'repositories', from: 'repo', to: 'name_with_owner', on_delete: 'CASCADE'
  });
  raw.pragma('foreign_keys = ON');
  assert.throws(() => raw.prepare('INSERT INTO pull_requests(repo, number, payload) VALUES(?, ?, ?)').run('missing/repo', 1, '{}'), /FOREIGN KEY constraint failed/);

  assert.equal(db.getSetting('missing'), null);
  db.setSetting('viewer_login', 'alice');
  assert.equal(db.getSetting('viewer_login'), 'alice');
  db.setSetting('viewer_login', 'bob');
  assert.equal(db.getSetting('viewer_login'), 'bob');

  assert.equal(db.ping(), true);
  db.close();
  assert.throws(() => db.ping());
});

test('deduplicates repos case-insensitively, cascades deletes, and guards stale writes', t => {
  const db = openDb(tempDbPath(t));
  t.after(() => db.close());

  assert.deepEqual(['Org/Repo', 'org/repo', 'ORG/REPO', 'alpha/beta'].map(r => db.addRepo(r)), ['Org/Repo', 'Org/Repo', 'Org/Repo', 'alpha/beta']);
  assert.deepEqual(db.repos(), ['alpha/beta', 'Org/Repo']);
  assert.deepEqual([db.hasRepo('Org/Repo'), db.hasRepo('org/repo'), db.hasRepo('unknown/repo')], [true, true, false]);

  assert.equal(db.replacePrs('org/repo', [{ number: 12, title: 'Fix' }, { number: 34, title: 'Feat' }]), true);
  assert.deepEqual(db.allPrs().map(({ repo, number, title }) => ({ repo, number, title })), [
    { repo: 'Org/Repo', number: 34, title: 'Feat' },
    { repo: 'Org/Repo', number: 12, title: 'Fix' }
  ]);

  db.removeRepo('ORG/repo');
  assert.deepEqual(db.repos(), ['alpha/beta']);
  assert.equal(db.hasRepo('Org/Repo'), false);
  assert.deepEqual(db.allPrs(), []);
  assert.equal(db.replacePrs('Org/Repo', [{ number: 2, title: 'Stale write' }]), false);
  assert.equal(db.replacePrs('never/existed', [{ number: 3, title: 'Ghost' }]), false);
  assert.deepEqual(db.allPrs(), []);
});

test('openDb works seamlessly with legacy databases lacking pull_requests foreign key', t => {
  const filename = tempDbPath(t);
  const legacy = new Database(filename);
  legacy.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL); CREATE TABLE repositories (name_with_owner TEXT PRIMARY KEY, added_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP); CREATE TABLE pull_requests (repo TEXT NOT NULL, number INTEGER NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(repo, number));');
  legacy.prepare('INSERT INTO repositories(name_with_owner) VALUES(?)').run('Org/Legacy');
  legacy.prepare('INSERT INTO pull_requests(repo, number, payload) VALUES(?, ?, ?)').run('Org/Legacy', 5, JSON.stringify({ number: 5, title: 'Old PR' }));
  legacy.close();

  const db = openDb(filename);
  t.after(() => db.close());
  assert.equal(db.hasRepo('org/legacy'), true);
  db.removeRepo('org/legacy');
  assert.deepEqual([db.repos(), db.allPrs(), db.replacePrs('Org/Legacy', [{ number: 6, title: 'Stale' }]), db.allPrs()], [[], [], false, []]);
});
