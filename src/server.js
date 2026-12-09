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

async function runWithConcurrency(items, limit, worker) {
  let index = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length) {
      const item = items[index++];
      await worker(item);
    }
  });
  await Promise.all(workers);
}

export function createDashboard({
  env = process.env,
  dataDir = env.DATA_DIR || path.join(root, 'data'),
  publicDir = path.join(root, 'public'),
  now = Date.now,
  db = openDb(path.join(dataDir, 'dashboard.sqlite')),
  secrets = secretStore(dataDir),
  managedToken: rawManaged = env.GITHUB_TOKEN,
  github: ghOverrides,
  concurrency = 4,
  maxClients = 50,
  sseHeartbeatMs = 25_000,
  ...pollerOpts
} = {}) {
  const github = { viewer, fetchPullRequests, searchRepositories, ...ghOverrides };
  const managedToken = readManagedToken(rawManaged);
  const fetchConcurrency = Number.isFinite(concurrency) && concurrency >= 1 ? Math.floor(concurrency) : 4;
  const maxSseClients = Number.isFinite(maxClients) && maxClients >= 1 ? Math.floor(maxClients) : 50;
  const heartbeatMs = Number.isFinite(sseHeartbeatMs) && sseHeartbeatMs > 0 ? sseHeartbeatMs : 0;
  const clients = new Set();

  let lastUpdate = db.getSetting('last_update');
  let topLevelError = null;
  let repoErrors = {};
  let lastError = null;
  let rateLimit = null;
  let viewerLogin = db.getSetting('viewer_login');
  let managedTokenValidated = false;
  let lastBroadcastPayload = null;
  let heartbeatTimer = null;
  let closing = null;

  const persistedToken = () => { try { return secrets.decrypt(db.getSetting('github_token')); } catch { return null; } };
  const token = () => resolveToken(managedToken, persistedToken());
  const isClosed = (res, req) => res.writableEnded || res.destroyed || res.closed || Boolean(req?.destroyed);

  function summarizeErrors() {
    const entries = Object.entries(repoErrors);
    if (entries.length) return entries.map(([r, m]) => `${r}: ${m}`).join('; ');
    return topLevelError;
  }

  function isRepoWatched(repo) {
    if (typeof db.hasRepo === 'function') return db.hasRepo(repo);
    const target = repo.toLowerCase();
    return db.repos().some(r => r.toLowerCase() === target);
  }

  function stopHeartbeat() {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  }

  function startHeartbeat() {
    if (heartbeatTimer || !heartbeatMs) return;
    heartbeatTimer = setInterval(() => {
      for (const client of [...clients]) if (!send(client, ': ping\n\n')) dropClient(client);
    }, heartbeatMs);
    heartbeatTimer.unref?.();
  }

  const dropClient = client => {
    if (clients.delete(client)) {
      if (!clients.size) {
        stopHeartbeat();
        lastBroadcastPayload = null;
      }
      poller.onClientDisconnect();
    }
  };

  function snapshot() {
    const grouped = Object.fromEntries(db.repos().map(repo => [repo, []]));
    for (const pr of db.allPrs()) grouped[pr.repo]?.push({ ...pr, status: classify(pr, now(), 24, viewerLogin) });
    return { configured: Boolean(token()), viewerLogin, repos: grouped, lastUpdate, lastError, repoErrors: { ...repoErrors }, rateLimit };
  }

  function send(client, data, req) {
    if (isClosed(client, req)) return false;
    try { client.write(data); return !isClosed(client, req); }
    catch { client.destroy(); return false; }
  }

  function broadcast() {
    if (!clients.size) { lastBroadcastPayload = null; return; }
    const payload = JSON.stringify(snapshot());
    if (payload === lastBroadcastPayload) return;
    lastBroadcastPayload = payload;
    const data = `data: ${payload}\n\n`;
    for (const client of [...clients]) if (!send(client, data)) dropClient(client);
  }

  async function refresh() {
    if (!token()) return false;
    topLevelError = null;
    repoErrors = {};
    lastError = null;
    let passRateLimit = null;
    const recordRateLimit = next => {
      if (!next) return;
      if (!passRateLimit || (typeof next.remaining === 'number' && typeof passRateLimit.remaining === 'number' ? next.remaining <= passRateLimit.remaining : true)) {
        passRateLimit = next;
      }
      rateLimit = passRateLimit;
    };
    try {
      if (!viewerLogin || (managedToken && !managedTokenValidated)) {
        const identity = await github.viewer(token());
        viewerLogin = identity.viewer.login;
        managedTokenValidated = Boolean(managedToken);
        db.setSetting('viewer_login', viewerLogin);
        recordRateLimit(identity.rateLimit);
      }
      const repos = db.repos();
      const errorsByRepo = new Map();
      let succeeded = 0;
      await runWithConcurrency(repos, fetchConcurrency, async repo => {
        if (!isRepoWatched(repo)) return;
        try {
          const result = await github.fetchPullRequests(token(), repo);
          recordRateLimit(result.rateLimit);
          if (!isRepoWatched(repo)) return;
          db.replacePrs(repo, result.prs);
          succeeded += 1;
        } catch (error) {
          if (isRepoWatched(repo)) errorsByRepo.set(repo, error.message);
        }
      });
      repoErrors = Object.fromEntries(repos.filter(r => errorsByRepo.has(r)).map(r => [r, errorsByRepo.get(r)]));
      lastError = summarizeErrors();
      if (!repos.length || succeeded > 0) {
        lastUpdate = new Date(now()).toISOString();
        db.setSetting('last_update', lastUpdate);
      }
    } catch (error) {
      topLevelError = error.message;
      repoErrors = {};
      lastError = summarizeErrors();
    } finally {
      broadcast();
    }
    if (rateLimit?.remaining === 0 && rateLimit?.resetAt) {
      const resetMs = typeof rateLimit.resetAt === 'number' ? rateLimit.resetAt : Date.parse(String(rateLimit.resetAt));
      if (Number.isFinite(resetMs)) {
        const retryAfterMs = resetMs - now();
        if (retryAfterMs > 0) return { ok: true, retryAfterMs };
      }
    }
    return true;
  }

  const poller = createPoller({ ...pollerOpts, ...parsePollConfig(env, pollerOpts), refresh, initialLastRefreshAt: lastUpdate, now });
  const app = express();
  app.use(express.json({ limit: '32kb' }));
  app.use(express.static(publicDir));

  app.get('/health', (_req, res) => {
    try {
      db.ping?.();
    } catch {
      return res.status(503).json({ ok: false, error: 'Database unavailable' });
    }
    res.json({
      ok: true, configured: Boolean(token()), lastUpdate, refreshing: poller.isRefreshing(), clients: clients.size, polling: poller.mode()
    });
  });
  app.get('/api/state', (_req, res) => res.json(snapshot()));
  app.get('/api/events', (req, res) => {
    if (clients.size >= maxSseClients) {
      return res.status(503).json({ error: 'Too many active event streams' });
    }
    res.set({
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    res.flushHeaders();
    const payload = JSON.stringify(snapshot());
    if (!send(res, `data: ${payload}\n\n`, req)) return;
    if (!clients.size) lastBroadcastPayload = payload;
    clients.add(res);
    startHeartbeat();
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
      topLevelError = null;
      repoErrors = {};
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
    const target = `${req.params.owner}/${req.params.name}`;
    db.removeRepo(target);
    const targetLower = target.toLowerCase();
    for (const key of Object.keys(repoErrors)) {
      if (key.toLowerCase() === targetLower) delete repoErrors[key];
    }
    lastError = summarizeErrors();
    broadcast();
    res.status(204).end();
  });
  app.post('/api/refresh', (_req, res) => { void poller.triggerRefresh(); res.status(202).json({ refreshing: true }); });

  function close(server, { forceConnections = false, shutdownTimeoutMs = 5000 } = {}) {
    return (closing ??= (async () => {
      stopHeartbeat();
      const stopDone = poller.stop();
      for (const client of [...clients]) { dropClient(client); client.end(); }
      if (server) {
        let shutdownTimer = null;
        const closed = new Promise(resolve => server.close(resolve));
        if (forceConnections) {
          server.closeAllConnections?.();
        } else {
          server.closeIdleConnections?.();
          if (Number.isFinite(shutdownTimeoutMs) && shutdownTimeoutMs > 0) {
            shutdownTimer = setTimeout(() => { server.closeAllConnections?.(); }, shutdownTimeoutMs);
            shutdownTimer.unref?.();
          }
        }
        try {
          await closed;
        } finally {
          if (shutdownTimer) clearTimeout(shutdownTimer);
        }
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
