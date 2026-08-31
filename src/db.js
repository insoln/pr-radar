import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';

export function openDb(filename) {
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  const db = new Database(filename);
  db.pragma('journal_mode = WAL');
  db.exec(`
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS repositories (
      name_with_owner TEXT PRIMARY KEY,
      added_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS pull_requests (
      repo TEXT NOT NULL,
      number INTEGER NOT NULL,
      payload TEXT NOT NULL,
      PRIMARY KEY(repo, number)
    );
  `);
  return {
    getSetting: key => db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value ?? null,
    setSetting: (key, value) => db.prepare(`INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(key, value),
    repos: () => db.prepare('SELECT name_with_owner FROM repositories ORDER BY lower(name_with_owner)').all().map(r => r.name_with_owner),
    addRepo: repo => db.prepare('INSERT OR IGNORE INTO repositories(name_with_owner) VALUES(?)').run(repo),
    removeRepo: repo => { const tx = db.transaction(() => { db.prepare('DELETE FROM repositories WHERE name_with_owner=?').run(repo); db.prepare('DELETE FROM pull_requests WHERE repo=?').run(repo); }); tx(); },
    replacePrs: (repo, prs) => { const tx = db.transaction(() => { db.prepare('DELETE FROM pull_requests WHERE repo=?').run(repo); const insert = db.prepare('INSERT INTO pull_requests(repo,number,payload) VALUES(?,?,?)'); for (const pr of prs) insert.run(repo, pr.number, JSON.stringify(pr)); }); tx(); },
    allPrs: () => db.prepare('SELECT repo,payload FROM pull_requests ORDER BY repo, number DESC').all().map(r => ({ repo: r.repo, ...JSON.parse(r.payload) })),
    close: () => db.close()
  };
}
