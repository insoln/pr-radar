import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';

export function openDb(filename) {
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  const db = new Database(filename);
  try {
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

    const getSetting = db.prepare('SELECT value FROM settings WHERE key = ?');
    const setSetting = db.prepare('INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
    const listRepos = db.prepare('SELECT name_with_owner FROM repositories ORDER BY lower(name_with_owner)');
    const findRepo = db.prepare('SELECT name_with_owner FROM repositories WHERE lower(name_with_owner) = lower(?) ORDER BY added_at, name_with_owner LIMIT 1');
    const insertRepo = db.prepare('INSERT OR IGNORE INTO repositories(name_with_owner) VALUES(?)');
    const deleteRepo = db.prepare('DELETE FROM repositories WHERE lower(name_with_owner) = lower(?)');
    const deletePrs = db.prepare('DELETE FROM pull_requests WHERE lower(repo) = lower(?)');
    const insertPr = db.prepare('INSERT INTO pull_requests(repo, number, payload) VALUES(?, ?, ?)');
    const listPrs = db.prepare('SELECT repo, payload FROM pull_requests ORDER BY repo, number DESC');
    const ping = db.prepare('SELECT 1');

    return {
      getSetting: key => getSetting.get(key)?.value ?? null,
      setSetting: (key, value) => setSetting.run(key, value),
      repos: () => listRepos.all().map(r => r.name_with_owner),
      hasRepo: repo => Boolean(findRepo.get(repo)),
      addRepo: db.transaction(repo => {
        const existing = findRepo.get(repo);
        if (existing) return existing.name_with_owner;
        insertRepo.run(repo);
        return repo;
      }),
      removeRepo: db.transaction(repo => { deleteRepo.run(repo); deletePrs.run(repo); }),
      replacePrs: db.transaction((repo, prs) => {
        const existing = findRepo.get(repo);
        if (!existing) return false;
        deletePrs.run(existing.name_with_owner);
        for (const pr of prs) insertPr.run(existing.name_with_owner, pr.number, JSON.stringify(pr));
        return true;
      }),
      allPrs: () => listPrs.all().map(r => ({ repo: r.repo, ...JSON.parse(r.payload) })),
      ping: () => { ping.get(); return true; },
      close: () => db.close()
    };
  } catch (err) {
    db.close();
    throw err;
  }
}
