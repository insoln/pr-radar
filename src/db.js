import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';

export function openDb(filename) {
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  const db = new Database(filename);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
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
      PRIMARY KEY(repo, number),
      FOREIGN KEY (repo) REFERENCES repositories(name_with_owner) ON DELETE CASCADE
    );
  `);

  const getSettingStmt = db.prepare('SELECT value FROM settings WHERE key = ?');
  const setSettingStmt = db.prepare('INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  const listReposStmt = db.prepare('SELECT name_with_owner FROM repositories ORDER BY lower(name_with_owner)');
  const findRepoStmt = db.prepare('SELECT name_with_owner FROM repositories WHERE lower(name_with_owner) = lower(?) LIMIT 1');
  const insertRepoStmt = db.prepare('INSERT OR IGNORE INTO repositories(name_with_owner) VALUES(?)');
  const deleteRepoStmt = db.prepare('DELETE FROM repositories WHERE lower(name_with_owner) = lower(?)');
  const deletePrsByRepoStmt = db.prepare('DELETE FROM pull_requests WHERE lower(repo) = lower(?)');
  const insertPrStmt = db.prepare('INSERT INTO pull_requests(repo, number, payload) VALUES(?, ?, ?)');
  const listPrsStmt = db.prepare('SELECT repo, payload FROM pull_requests ORDER BY repo, number DESC');
  const pingStmt = db.prepare('SELECT 1');

  const addRepoTx = db.transaction(repo => {
    const existing = findRepoStmt.get(repo);
    if (existing) return existing.name_with_owner;
    insertRepoStmt.run(repo);
    return repo;
  });

  const removeRepoTx = db.transaction(repo => {
    deleteRepoStmt.run(repo);
    deletePrsByRepoStmt.run(repo);
  });

  const replacePrsTx = db.transaction((repo, prs) => {
    const existing = findRepoStmt.get(repo);
    if (!existing) return false;
    const canonicalRepo = existing.name_with_owner;
    deletePrsByRepoStmt.run(canonicalRepo);
    for (const pr of prs) insertPrStmt.run(canonicalRepo, pr.number, JSON.stringify(pr));
    return true;
  });

  return {
    getSetting: key => getSettingStmt.get(key)?.value ?? null,
    setSetting: (key, value) => setSettingStmt.run(key, value),
    repos: () => listReposStmt.all().map(r => r.name_with_owner),
    hasRepo: repo => Boolean(findRepoStmt.get(repo)),
    addRepo: repo => addRepoTx(repo),
    removeRepo: repo => removeRepoTx(repo),
    replacePrs: (repo, prs) => replacePrsTx(repo, prs),
    allPrs: () => listPrsStmt.all().map(r => ({ repo: r.repo, ...JSON.parse(r.payload) })),
    ping: () => { pingStmt.get(); return true; },
    close: () => db.close()
  };
}
