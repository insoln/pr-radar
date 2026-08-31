import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from './db.js';
import { classify } from './classify.js';
import { fetchPullRequests, searchRepositories, viewer } from './github.js';
import { secretStore } from './secrets.js';
import { managedToken as readManagedToken, resolveToken, tokenMutationError } from './token-policy.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const dataDir = process.env.DATA_DIR || path.join(root, 'data');
const port = Number(process.env.PORT || 4177);
const interval = Number(process.env.POLL_INTERVAL_MS || 60_000);
const db = openDb(path.join(dataDir, 'dashboard.sqlite'));
const secrets = secretStore(dataDir);
const managedToken = readManagedToken(process.env.GITHUB_TOKEN);
const clients = new Set();
let lastUpdate = null;
let lastError = null;
let rateLimit = null;
let viewerLogin = db.getSetting('viewer_login');
let managedTokenValidated = false;
let refreshing = false;

function persistedToken() { try { return secrets.decrypt(db.getSetting('github_token')); } catch { return null; } }
function token() { return resolveToken(managedToken, persistedToken()); }
function snapshot() {
  const grouped = Object.fromEntries(db.repos().map(repo => [repo, []]));
  for (const pr of db.allPrs()) grouped[pr.repo]?.push({ ...pr, status: classify(pr, Date.now(), 24, viewerLogin) });
  return { configured: Boolean(token()), viewerLogin, repos: grouped, lastUpdate, lastError, rateLimit };
}
function broadcast() { const data = `data: ${JSON.stringify(snapshot())}\n\n`; for (const client of clients) client.write(data); }
async function refresh() {
  if (refreshing || !token()) return;
  refreshing = true; lastError = null;
  try {
    if (!viewerLogin || (managedToken && !managedTokenValidated)) {
      const identity = await viewer(token());
      viewerLogin = identity.viewer.login;
      managedTokenValidated = Boolean(managedToken);
      db.setSetting('viewer_login', viewerLogin);
      rateLimit = identity.rateLimit;
    }
    for (const repo of db.repos()) {
      try { const result = await fetchPullRequests(token(), repo); db.replacePrs(repo, result.prs); rateLimit = result.rateLimit; }
      catch (error) { lastError = `${repo}: ${error.message}`; }
    }
    lastUpdate = new Date().toISOString();
  } catch (error) { lastError = error.message; }
  finally { refreshing = false; broadcast(); }
}

const app = express();
app.use(express.json({ limit: '32kb' }));
app.use(express.static(path.join(root, 'public')));
app.get('/health', (_req, res) => res.json({ ok: true, configured: Boolean(token()), lastUpdate, refreshing }));
app.get('/api/state', (_req, res) => res.json(snapshot()));
app.get('/api/events', (req, res) => {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' }); res.flushHeaders();
  clients.add(res); res.write(`data: ${JSON.stringify(snapshot())}\n\n`);
  req.on('close', () => clients.delete(res));
});
app.post('/api/token', async (req, res) => {
  const mutationError = tokenMutationError(managedToken);
  if (mutationError) return res.status(409).json({ error: mutationError });
  const pat = String(req.body.token || '').trim();
  if (!pat) return res.status(400).json({ error: 'Token is required' });
  try { const identity = await viewer(pat); viewerLogin = identity.viewer.login; db.setSetting('github_token', secrets.encrypt(pat)); db.setSetting('viewer_login', viewerLogin); rateLimit = identity.rateLimit; lastError = null; res.json({ login: viewerLogin }); setImmediate(refresh); }
  catch (error) { res.status(400).json({ error: error.message }); }
});
app.get('/api/repositories/search', async (req, res) => {
  if (!token()) return res.status(401).json({ error: 'Configure a token first' });
  try { const data = await searchRepositories(token(), String(req.query.q || '')); rateLimit = data.rateLimit; res.json(data.search.nodes); }
  catch (error) { res.status(502).json({ error: error.message }); }
});
app.post('/api/repositories', async (req, res) => {
  const repo = String(req.body.repository || '').trim();
  if (!/^[^/]+\/[^/]+$/.test(repo)) return res.status(400).json({ error: 'Use owner/repository' });
  db.addRepo(repo); res.status(201).json({ repository: repo }); await refresh();
});
app.delete('/api/repositories/:owner/:name', async (req, res) => { db.removeRepo(`${req.params.owner}/${req.params.name}`); broadcast(); res.status(204).end(); });
app.post('/api/refresh', (_req, res) => { setImmediate(refresh); res.status(202).json({ refreshing: true }); });

const server = app.listen(port, '0.0.0.0', () => { console.log(`GitHub Dashboard listening on http://0.0.0.0:${port}`); setImmediate(refresh); });
const timer = setInterval(refresh, interval);
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => { clearInterval(timer); server.close(() => { db.close(); process.exit(0); }); });
