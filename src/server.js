import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from './db.js';
import { classify } from './classify.js';
import { fetchPullRequests, searchRepositories, viewer } from './github.js';
import { createPoller, parsePollConfig } from './poller.js';
import { secretStore } from './secrets.js';
import { managedToken as readManagedToken, resolveToken, tokenMutationError } from './token-policy.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; object-src 'none'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer'
};

export function parsePort(value, fallback = 4177) {
  const text = String(value ?? '').trim();
  if (!/^\d+$/.test(text)) return fallback;
  const port = Number(text);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : fallback;
}

function isValidRepository(repo) {
  if (!REPO_PATTERN.test(repo)) return false;
  const [owner, name] = repo.split('/');
  return owner !== '.' && owner !== '..' && name !== '.' && name !== '..';
}

function csrfProtection(req, res, next) {
  if (req.method !== 'POST' && req.method !== 'DELETE') return next();
  const fetchSite = req.get('sec-fetch-site');
  if (fetchSite && fetchSite.toLowerCase() === 'cross-site') {
    return res.status(403).json({ error: 'Cross-site request blocked' });
  }
  const origin = req.get('origin');
  if (origin) {
    let originHost;
    try { originHost = new URL(origin).host; }
    catch { return res.status(403).json({ error: 'Cross-site request blocked' }); }
    const host = req.get('host');
    if (!host || originHost.toLowerCase() !== host.toLowerCase()) {
      return res.status(403).json({ error: 'Cross-site request blocked' });
    }
  }
  return next();
}

export function createDashboard({
  env = process.env,
  dataDir = env.DATA_DIR || path.join(root, 'data'),
  publicDir = path.join(root, 'public'),
  now = Date.now,
  db = openDb(path.join(dataDir, 'dashboard.sqlite')),
  secrets = secretStore(dataDir, env),
  managedToken: rawManaged = env.GITHUB_TOKEN,
  github: ghOverrides,
  ...pollerOpts
} = {}) {
  const github = { viewer, fetchPullRequests, searchRepositories, ...ghOverrides };
  const managedToken = readManagedToken(rawManaged);
  const clients = new Set();

  let lastUpdate = db.getSetting('last_update');
  let lastError = null;
  let rateLimit = null;
  let viewerLogin = db.getSetting('viewer_login');
  let managedTokenValidated = false;
  let closing = null;

  let cachedPersistedToken = null;
  let persistedTokenLoaded = false;
  let decryptWarned = false;

  const invalidateTokenCache = () => {
    cachedPersistedToken = null;
    persistedTokenLoaded = false;
    decryptWarned = false;
  };
  const persistedToken = () => {
    if (persistedTokenLoaded) return cachedPersistedToken;
    const raw = db.getSetting('github_token');
    if (!raw) {
      cachedPersistedToken = null;
      persistedTokenLoaded = true;
      return null;
    }
    try {
      cachedPersistedToken = secrets.decrypt(raw);
      persistedTokenLoaded = true;
      decryptWarned = false;
      return cachedPersistedToken;
    } catch (error) {
      if (!decryptWarned) {
        decryptWarned = true;
        console.error(`Failed to decrypt persisted GitHub token: ${error.message}`);
      }
      cachedPersistedToken = null;
      persistedTokenLoaded = true;
      return null;
    }
  };
  const token = () => (managedToken ? resolveToken(managedToken, null) : resolveToken(managedToken, persistedToken()));
  const dropClient = client => { if (clients.delete(client)) poller.onClientDisconnect(); };
  const isClosed = (res, req) => res.writableEnded || res.destroyed || res.closed || Boolean(req?.destroyed);

  function snapshot() {
    const grouped = Object.fromEntries(db.repos().map(repo => [repo, []]));
    for (const pr of db.allPrs()) grouped[pr.repo]?.push({ ...pr, status: classify(pr, now(), 24, viewerLogin) });
    return { configured: Boolean(token()), viewerLogin, repos: grouped, lastUpdate, lastError, rateLimit };
  }

  function send(client, data, req) {
    if (isClosed(client, req)) return false;
    try { client.write(data); return !isClosed(client, req); }
    catch { client.destroy(); return false; }
  }

  function broadcast() {
    if (!clients.size) return;
    const data = `data: ${JSON.stringify(snapshot())}\n\n`;
    for (const client of [...clients]) if (!send(client, data)) dropClient(client);
  }

  async function refresh() {
    if (!token()) return false;
    lastError = null;
    try {
      if (!viewerLogin || (managedToken && !managedTokenValidated)) {
        const identity = await github.viewer(token());
        viewerLogin = identity.viewer.login;
        managedTokenValidated = Boolean(managedToken);
        db.setSetting('viewer_login', viewerLogin);
        rateLimit = identity.rateLimit;
      }
      const repos = db.repos();
      let succeeded = 0;
      for (const repo of repos) {
        try {
          const result = await github.fetchPullRequests(token(), repo);
          db.replacePrs(repo, result.prs);
          rateLimit = result.rateLimit;
          succeeded += 1;
        } catch (error) { lastError = `${repo}: ${error.message}`; }
      }
      if (!repos.length || succeeded > 0) {
        lastUpdate = new Date(now()).toISOString();
        db.setSetting('last_update', lastUpdate);
      }
    } catch (error) { lastError = error.message; }
    finally { broadcast(); }
    return true;
  }

  const poller = createPoller({ ...pollerOpts, ...parsePollConfig(env, pollerOpts), refresh, initialLastRefreshAt: lastUpdate, now });
  const app = express();
  app.disable('x-powered-by');
  app.use((_req, res, next) => { res.set(SECURITY_HEADERS); next(); });
  app.use('/api', csrfProtection);
  app.use(express.json({ limit: '32kb' }));
  app.use((err, _req, res, next) => {
    if (!err) return next();
    if (err.type === 'entity.too.large' || err.status === 413) {
      return res.status(413).json({ error: 'Request body too large' });
    }
    if (err.type === 'entity.parse.failed' || err instanceof SyntaxError) {
      return res.status(400).json({ error: 'Invalid JSON body' });
    }
    return next(err);
  });
  app.use(express.static(publicDir));

  app.get('/health', (_req, res) => res.json({
    ok: true, configured: Boolean(token()), lastUpdate, refreshing: poller.isRefreshing(), clients: clients.size, polling: poller.mode()
  }));
  app.get('/api/state', (_req, res) => res.json(snapshot()));
  app.get('/api/events', (req, res) => {
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.flushHeaders();
    if (!send(res, `data: ${JSON.stringify(snapshot())}\n\n`, req)) return;
    clients.add(res);
    const onEnd = () => dropClient(res);
    res.once('close', onEnd);
    res.once('error', onEnd);
    poller.onClientConnect();
  });
  app.post('/api/token', async (req, res) => {
    const mutationError = tokenMutationError(managedToken);
    if (mutationError) return res.status(409).json({ error: mutationError });
    const pat = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
    if (!pat) return res.status(400).json({ error: 'Token is required' });
    try {
      const identity = await github.viewer(pat);
      viewerLogin = identity.viewer.login;
      db.setSetting('github_token', secrets.encrypt(pat));
      db.setSetting('viewer_login', viewerLogin);
      invalidateTokenCache();
      rateLimit = identity.rateLimit;
      lastError = null;
      res.json({ login: viewerLogin });
      void poller.triggerRefresh();
    } catch (error) { res.status(400).json({ error: error.message }); }
  });
  app.get('/api/repositories/search', async (req, res) => {
    if (!token()) return res.status(401).json({ error: 'Configure a token first' });
    try { const data = await github.searchRepositories(token(), String(req.query.q || '')); rateLimit = data.rateLimit; res.json(data.search.nodes); }
    catch (error) { res.status(502).json({ error: error.message }); }
  });
  app.post('/api/repositories', (req, res) => {
    const repo = typeof req.body?.repository === 'string' ? req.body.repository.trim() : '';
    if (!isValidRepository(repo)) return res.status(400).json({ error: 'Use owner/repository' });
    db.addRepo(repo);
    res.status(201).json({ repository: repo });
    if (token()) void poller.triggerRefresh(); else broadcast();
  });
  app.delete('/api/repositories/:owner/:name', (req, res) => {
    const repo = `${req.params.owner}/${req.params.name}`;
    if (!isValidRepository(repo)) return res.status(400).json({ error: 'Use owner/repository' });
    db.removeRepo(repo);
    broadcast();
    res.status(204).end();
  });
  app.post('/api/refresh', (_req, res) => { void poller.triggerRefresh(); res.status(202).json({ refreshing: true }); });

  function close(server, { forceConnections = false } = {}) {
    return (closing ??= (async () => {
      const stopDone = poller.stop();
      for (const client of [...clients]) { dropClient(client); client.end(); }
      if (server) {
        const closed = new Promise(resolve => server.close(resolve));
        if (forceConnections) server.closeAllConnections?.(); else server.closeIdleConnections?.();
        await closed;
      }
      await stopDone;
      db.close();
    })());
  }

  return { app, db, poller, close };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = parsePort(process.env.PORT, 4177);
  const { app, poller, close } = createDashboard();
  const server = app.listen(port, '0.0.0.0', () => {
    console.log(`GitHub Dashboard listening on http://0.0.0.0:${port}`);
    poller.start();
  });
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => { void close(server).then(() => process.exit(0)); });
}
