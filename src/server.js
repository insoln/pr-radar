import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from './db.js';
import { classify, reviewStatus } from './classify.js';
import { fetchPullRequests, searchRepositories, viewer } from './github.js';
import { createPoller, parsePollConfig } from './poller.js';
import { secretStore } from './secrets.js';
import { managedToken as readManagedToken, resolveToken, tokenMutationError } from './token-policy.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function parseStaleHours(value, fallback = 24) {
  const text = String(value ?? '').trim();
  const num = text ? Number(text) : NaN;
  return Number.isFinite(num) && num > 0 ? num : fallback;
}

export function createDashboard({
  env = process.env,
  dataDir = env.DATA_DIR || path.join(root, 'data'),
  publicDir = path.join(root, 'public'),
  now = Date.now,
  db = openDb(path.join(dataDir, 'dashboard.sqlite')),
  secrets = secretStore(dataDir),
  managedToken: rawManaged = env.GITHUB_TOKEN,
  staleHours: rawStaleHours = env.STALE_PR_HOURS,
  github: ghOverrides,
  ...pollerOpts
} = {}) {
  const github = { viewer, fetchPullRequests, searchRepositories, ...ghOverrides };
  const managedToken = readManagedToken(rawManaged);
  const staleHours = parseStaleHours(rawStaleHours, 24);
  const clients = new Set();

  let lastUpdate = db.getSetting('last_update');
  let lastError = null;
  let rateLimit = null;
  let viewerLogin = db.getSetting('viewer_login');
  let managedTokenValidated = false;
  let closing = null;

  const persistedToken = () => { try { return secrets.decrypt(db.getSetting('github_token')); } catch { return null; } };
  const token = () => resolveToken(managedToken, persistedToken());
  const dropClient = client => { if (clients.delete(client)) poller.onClientDisconnect(); };
  const isClosed = (res, req) => res.writableEnded || res.destroyed || res.closed || Boolean(req?.destroyed);

  function snapshot({ refreshing = poller.isRefreshing() } = {}) {
    const grouped = Object.fromEntries(db.repos().map(repo => [repo, []]));
    for (const pr of db.allPrs()) {
      grouped[pr.repo]?.push({
        ...pr,
        status: classify(pr, now(), staleHours, viewerLogin),
        review: reviewStatus(pr, viewerLogin)
      });
    }
    return {
      configured: Boolean(token()),
      tokenManaged: Boolean(managedToken),
      refreshing,
      viewerLogin,
      repos: grouped,
      lastUpdate,
      lastError,
      rateLimit
    };
  }

  function send(client, data, req) {
    if (isClosed(client, req)) return false;
    try { client.write(data); return !isClosed(client, req); }
    catch { client.destroy(); return false; }
  }

  function broadcast(overrides) {
    if (!clients.size) return;
    const data = `data: ${JSON.stringify(snapshot(overrides))}\n\n`;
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
    finally { broadcast({ refreshing: false }); }
    return true;
  }

  const poller = createPoller({ ...pollerOpts, ...parsePollConfig(env, pollerOpts), refresh, initialLastRefreshAt: lastUpdate, now });
  const app = express();
  app.use(express.json({ limit: '32kb' }));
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
    const pat = String(req.body.token || '').trim();
    if (!pat) return res.status(400).json({ error: 'Token is required' });
    try {
      const identity = await github.viewer(pat);
      viewerLogin = identity.viewer.login;
      db.setSetting('github_token', secrets.encrypt(pat));
      db.setSetting('viewer_login', viewerLogin);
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
    const repo = String(req.body.repository || '').trim();
    if (!/^[^/]+\/[^/]+$/.test(repo)) return res.status(400).json({ error: 'Use owner/repository' });
    db.addRepo(repo);
    res.status(201).json({ repository: repo });
    if (token()) void poller.triggerRefresh(); else broadcast();
  });
  app.delete('/api/repositories/:owner/:name', (req, res) => {
    db.removeRepo(`${req.params.owner}/${req.params.name}`);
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
  const port = Number(process.env.PORT || 4177);
  const { app, poller, close } = createDashboard();
  const server = app.listen(port, '0.0.0.0', () => {
    console.log(`GitHub Dashboard listening on http://0.0.0.0:${port}`);
    poller.start();
  });
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => { void close(server).then(() => process.exit(0)); });
}
