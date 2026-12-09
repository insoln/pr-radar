import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from './db.js';
import { classify, reviewStatus } from './classify.js';
import { fetchPullRequests, searchRepositories, viewer } from './github.js';
import { createPoller, parsePollConfig } from './poller.js';
import { secretStore } from './secrets.js';
import { managedToken as readManagedToken, resolveToken, tokenMutationError } from './token-policy.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const resetMsOf = rl => (rl?.resetAt == null ? NaN : typeof rl.resetAt === 'number' ? rl.resetAt : Date.parse(String(rl.resetAt)));

async function runWithConcurrency(items, limit, worker) {
  let i = 0;
  const n = Math.min(Number.isFinite(limit) && limit >= 1 ? Math.floor(limit) : 4, items.length);
  await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) await worker(items[i++]); }));
}

function pickRateLimit(cur, next) {
  if (!next) return cur;
  if (!cur) return next;
  const a = resetMsOf(cur), b = resetMsOf(next);
  if (Number.isFinite(a) && Number.isFinite(b) && a !== b) return b > a ? next : cur;
  return typeof next.remaining === 'number' && typeof cur.remaining === 'number' && next.remaining > cur.remaining ? cur : next;
}

const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; object-src 'none'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer'
};

export function parsePort(value, fallback = 4177) {
  const port = /^\d+$/.test(String(value ?? '').trim()) ? Number(String(value).trim()) : NaN;
  return port >= 1 && port <= 65535 ? port : fallback;
}
const isValidRepository = repo => /^[A-Za-z0-9_.-]{1,39}\/[A-Za-z0-9_.-]{1,100}$/.test(repo) && !repo.split('/').some(p => p === '.' || p === '..');
function csrfProtection(req, res, next) {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
  const deny = () => res.status(403).json({ error: 'Cross-site request blocked' });
  const fetchSite = req.get('sec-fetch-site');
  if (fetchSite !== undefined && fetchSite.trim().toLowerCase() !== 'same-origin') return deny();
  const origin = req.get('origin');
  if (origin !== undefined) {
    let parsed;
    try { parsed = new URL(origin); } catch { return deny(); }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return deny();
    const host = (req.get('host') || '').trim().toLowerCase().replace(parsed.protocol === 'https:' ? /:443$/ : /:80$/, '');
    if (!host || parsed.host.toLowerCase() !== host) return deny();
  }
  return next();
}

const parseStaleHours = (v, fb = 24) => { const n = Number(v ?? ''); return Number.isFinite(n) && n > 0 ? n : fb; };

export function createDashboard({
  env = process.env,
  dataDir = env.DATA_DIR || path.join(root, 'data'),
  publicDir = path.join(root, 'public'),
  now = Date.now,
  secrets = secretStore(dataDir, env),
  db = (fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 }), openDb(path.join(dataDir, 'dashboard.sqlite'))),
  managedToken: rawManaged = env.GITHUB_TOKEN,
  staleHours: rawStaleHours = env.STALE_PR_HOURS,
  github: ghOverrides,
  concurrency = 4,
  maxClients = 50,
  sseHeartbeatMs = 25_000,
  ...pollerOpts
} = {}) {
  const github = { viewer, fetchPullRequests, searchRepositories, ...ghOverrides };
  const managedToken = readManagedToken(rawManaged);
  const staleHours = parseStaleHours(rawStaleHours, 24);
  const clients = new Set();

  let lastUpdate = db.getSetting('last_update');
  let repoErrors = {};
  let lastError = null;
  let rateLimit = null;
  let viewerLogin = db.getSetting('viewer_login');
  let managedTokenValidated = false;
  let lastBroadcastPayload = null;
  let heartbeatTimer = null;
  let closing = null;

  let cachedRaw, cachedToken, warnedRaw;
  const persistedToken = () => {
    const raw = db.getSetting('github_token');
    if (!raw) return (cachedRaw = cachedToken = warnedRaw = undefined, null);
    if (raw === cachedRaw) return cachedToken;
    try {
      cachedToken = secrets.decrypt(raw);
      return (cachedRaw = raw, warnedRaw = undefined, cachedToken);
    } catch (error) {
      if (warnedRaw !== raw) { warnedRaw = raw; console.error(`Failed to decrypt persisted GitHub token: ${error.message}`); }
      return (cachedRaw = raw, cachedToken = null);
    }
  };
  const token = () => resolveToken(managedToken, managedToken ? null : persistedToken());
  const isClosed = (res, req) => res.writableEnded || res.destroyed || res.closed || Boolean(req?.destroyed);
  const isWatched = repo => (db.hasRepo ? db.hasRepo(repo) : db.repos().some(r => r.toLowerCase() === repo.toLowerCase()));
  const formatErrors = errs => Object.entries(errs).map(([r, m]) => `${r}: ${m}`).join('; ') || null;
  const isExhausted = rl => rl?.remaining === 0 && resetMsOf(rl) > now();
  const stopHeartbeat = () => { if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; } };
  const startHeartbeat = () => {
    if (heartbeatTimer || !(Number.isFinite(sseHeartbeatMs) && sseHeartbeatMs > 0)) return;
    heartbeatTimer = setInterval(() => { for (const c of [...clients]) if (!send(c, ': ping\n\n')) dropClient(c); }, sseHeartbeatMs);
    heartbeatTimer.unref?.();
  };
  const dropClient = client => {
    if (!clients.delete(client)) return;
    if (!clients.size) { stopHeartbeat(); lastBroadcastPayload = null; }
    poller.onClientDisconnect();
  };

  function snapshot({ refreshing = poller.isRefreshing() } = {}) {
    const grouped = Object.fromEntries(db.repos().map(repo => [repo, []]));
    for (const pr of db.allPrs()) {
      grouped[pr.repo]?.push({ ...pr, status: classify(pr, now(), staleHours, viewerLogin), review: reviewStatus(pr, viewerLogin) });
    }
    return { configured: Boolean(token()), tokenManaged: Boolean(managedToken), refreshing, viewerLogin, repos: grouped, lastUpdate, lastError, repoErrors: { ...repoErrors }, rateLimit };
  }

  function send(client, data, req) {
    if (isClosed(client, req)) return false;
    try { client.write(data); return !isClosed(client, req); }
    catch { client.destroy(); return false; }
  }

  function broadcast(overrides) {
    if (!clients.size) { lastBroadcastPayload = null; return; }
    const payload = JSON.stringify(snapshot(overrides));
    if (payload === lastBroadcastPayload) return;
    lastBroadcastPayload = payload;
    const data = `data: ${payload}\n\n`;
    for (const client of [...clients]) if (!send(client, data)) dropClient(client);
  }

  async function refresh() {
    if (!token()) return false;
    let passLimit = null;
    const recordRateLimit = next => {
      passLimit = pickRateLimit(passLimit, next);
      rateLimit = pickRateLimit(rateLimit, next);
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
      await runWithConcurrency(repos, concurrency, async repo => {
        if (!isWatched(repo) || isExhausted(passLimit)) return;
        try {
          const result = await github.fetchPullRequests(token(), repo);
          recordRateLimit(result.rateLimit);
          if (!isWatched(repo)) return;
          db.replacePrs(repo, result.prs);
          succeeded += 1;
        } catch (error) {
          if (isWatched(repo)) errorsByRepo.set(repo, error.message);
        }
      });
      repoErrors = Object.fromEntries(repos.filter(r => errorsByRepo.has(r) && isWatched(r)).map(r => [r, errorsByRepo.get(r)]));
      lastError = formatErrors(repoErrors);
      if (!repos.length || succeeded > 0) {
        lastUpdate = new Date(now()).toISOString();
        db.setSetting('last_update', lastUpdate);
      }
    } catch (error) {
      repoErrors = {};
      lastError = error.message;
    } finally {
      broadcast({ refreshing: false });
    }
    const activeLimit = passLimit ?? rateLimit;
    return isExhausted(activeLimit) ? { ok: true, retryAfterMs: resetMsOf(activeLimit) - now() } : true;
  }

  const poller = createPoller({ ...pollerOpts, ...parsePollConfig(env, pollerOpts), refresh, initialLastRefreshAt: lastUpdate, now });
  const app = express();
  app.disable('x-powered-by');
  app.use((_req, res, next) => { res.set(SECURITY_HEADERS); next(); });
  app.use('/api', csrfProtection);
  app.use(express.json({ limit: '32kb' }));
  app.use((err, _req, res, next) => {
    if (err.type === 'entity.too.large' || err.status === 413) return res.status(413).json({ error: 'Request body too large' });
    if (err.type === 'entity.parse.failed' || err instanceof SyntaxError) return res.status(400).json({ error: 'Invalid JSON body' });
    return next(err);
  });
  app.use(express.static(publicDir));

  app.get('/health', (_req, res) => {
    try { db.ping?.(); } catch { return res.status(503).json({ ok: false, error: 'Database unavailable' }); }
    res.json({
      ok: true, configured: Boolean(token()), lastUpdate, refreshing: poller.isRefreshing(), clients: clients.size, polling: poller.mode()
    });
  });
  app.get('/api/state', (_req, res) => res.json(snapshot()));
  app.get('/api/events', (req, res) => {
    if (closing) return res.status(503).json({ error: 'Server shutting down' });
    if (clients.size >= (Number.isFinite(maxClients) && maxClients >= 1 ? Math.floor(maxClients) : 50)) return res.status(503).json({ error: 'Too many active event streams' });
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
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
    const pat = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
    if (!pat) return res.status(400).json({ error: 'Token is required' });
    try {
      const identity = await github.viewer(pat);
      viewerLogin = identity.viewer.login;
      db.setSetting('github_token', secrets.encrypt(pat));
      db.setSetting('viewer_login', viewerLogin);
      rateLimit = identity.rateLimit;
      repoErrors = {};
      lastError = null;
      res.json({ login: viewerLogin });
      void poller.triggerRefresh();
    } catch (error) { res.status(400).json({ error: error.message }); }
  });
  app.get('/api/repositories/search', async (req, res) => {
    if (!token()) return res.status(401).json({ error: 'Configure a token first' });
    try { const data = await github.searchRepositories(token(), String(req.query.q || '')); rateLimit = pickRateLimit(rateLimit, data.rateLimit); res.json(data.search.nodes); }
    catch (error) { res.status(502).json({ error: error.message }); }
  });
  app.post('/api/repositories', (req, res) => {
    const repo = typeof req.body?.repository === 'string' ? req.body.repository.trim() : '';
    if (!isValidRepository(repo)) return res.status(400).json({ error: 'Use owner/repository' });
    res.status(201).json({ repository: db.addRepo(repo) || repo });
    if (token()) void poller.triggerRefresh(); else broadcast();
  });
  app.delete('/api/repositories/:owner/:name', (req, res) => {
    const target = `${req.params.owner}/${req.params.name}`;
    if (!isValidRepository(target)) return res.status(400).json({ error: 'Use owner/repository' });
    db.removeRepo(target);
    const matched = Object.keys(repoErrors).filter(k => k.toLowerCase() === target.toLowerCase());
    if (matched.length) { matched.forEach(k => delete repoErrors[k]); lastError = formatErrors(repoErrors); }
    broadcast();
    res.status(204).end();
  });
  app.post('/api/refresh', (_req, res) => { const refreshing = Boolean(token()); if (refreshing) void poller.triggerRefresh(); res.status(202).json({ refreshing }); });

  function close(server, { forceConnections = false, shutdownTimeoutMs = 5000 } = {}) {
    return (closing ??= (async () => {
      stopHeartbeat();
      const stopDone = poller.stop();
      for (const client of [...clients]) { dropClient(client); client.end(); }
      if (server) {
        const closed = new Promise(resolve => server.close(resolve));
        let timer = null;
        if (forceConnections) server.closeAllConnections?.();
        else {
          server.closeIdleConnections?.();
          if (Number.isFinite(shutdownTimeoutMs) && shutdownTimeoutMs > 0) (timer = setTimeout(() => server.closeAllConnections?.(), shutdownTimeoutMs)).unref?.();
        }
        try { await closed; } finally { clearTimeout(timer); }
      }
      stopHeartbeat();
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
