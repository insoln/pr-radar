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

export function createDashboard(options = {}) {
  const dataDir = options.dataDir || path.join(root, 'data');
  const publicDir = options.publicDir || path.join(root, 'public');
  const env = options.env ?? process.env;
  const envPollConfig = parsePollConfig(env);
  const pollIntervalMs = options.pollIntervalMs ?? envPollConfig.pollIntervalMs;
  const idlePollIntervalMs = options.idlePollIntervalMs ?? envPollConfig.idlePollIntervalMs;
  const staleAfterMs = options.staleAfterMs ?? envPollConfig.staleAfterMs;
  const now = options.now ?? (() => Date.now());
  const github = {
    viewer: options.github?.viewer ?? viewer,
    fetchPullRequests: options.github?.fetchPullRequests ?? fetchPullRequests,
    searchRepositories: options.github?.searchRepositories ?? searchRepositories
  };

  const db = options.db ?? openDb(path.join(dataDir, 'dashboard.sqlite'));
  const secrets = options.secrets ?? secretStore(dataDir);
  const managedToken = readManagedToken(options.managedToken ?? env.GITHUB_TOKEN);
  const clients = new Set();

  let lastUpdate = db.getSetting('last_update');
  let lastError = null;
  let rateLimit = null;
  let viewerLogin = db.getSetting('viewer_login');
  let managedTokenValidated = false;
  let refreshing = false;

  function persistedToken() {
    try { return secrets.decrypt(db.getSetting('github_token')); }
    catch { return null; }
  }

  function token() {
    return resolveToken(managedToken, persistedToken());
  }

  function snapshot() {
    const grouped = Object.fromEntries(db.repos().map(repo => [repo, []]));
    for (const pr of db.allPrs()) grouped[pr.repo]?.push({ ...pr, status: classify(pr, now(), 24, viewerLogin) });
    return { configured: Boolean(token()), viewerLogin, repos: grouped, lastUpdate, lastError, rateLimit };
  }

  function disconnectClient(client) {
    if (clients.delete(client)) poller.onClientDisconnect();
  }

  function broadcast() {
    const data = `data: ${JSON.stringify(snapshot())}\n\n`;
    for (const client of [...clients]) {
      if (client.writableEnded || client.destroyed) {
        disconnectClient(client);
        continue;
      }
      try {
        client.write(data);
      } catch {
        disconnectClient(client);
      }
    }
  }

  async function refresh() {
    if (refreshing || !token()) return false;
    refreshing = true;
    lastError = null;
    try {
      if (!viewerLogin || (managedToken && !managedTokenValidated)) {
        const identity = await github.viewer(token());
        viewerLogin = identity.viewer.login;
        managedTokenValidated = Boolean(managedToken);
        db.setSetting('viewer_login', viewerLogin);
        rateLimit = identity.rateLimit;
      }
      for (const repo of db.repos()) {
        try {
          const result = await github.fetchPullRequests(token(), repo);
          db.replacePrs(repo, result.prs);
          rateLimit = result.rateLimit;
        } catch (error) {
          lastError = `${repo}: ${error.message}`;
        }
      }
      lastUpdate = new Date(now()).toISOString();
      db.setSetting('last_update', lastUpdate);
    } catch (error) {
      lastError = error.message;
    } finally {
      refreshing = false;
      broadcast();
    }
    return true;
  }

  const poller = createPoller({
    pollIntervalMs,
    idlePollIntervalMs,
    staleAfterMs,
    refresh,
    initialLastRefreshAt: lastUpdate,
    now,
    schedule: options.schedule,
    cancel: options.cancel
  });

  const app = express();
  app.use(express.json({ limit: '32kb' }));
  app.use(express.static(publicDir));

  app.get('/health', (_req, res) => res.json({
    ok: true,
    configured: Boolean(token()),
    lastUpdate,
    refreshing,
    clients: clients.size,
    polling: poller.mode()
  }));

  app.get('/api/state', (_req, res) => res.json(snapshot()));

  app.get('/api/events', (_req, res) => {
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.flushHeaders();
    try {
      res.write(`data: ${JSON.stringify(snapshot())}\n\n`);
    } catch {
      return;
    }
    if (res.writableEnded || res.destroyed) return;
    clients.add(res);
    res.on('close', () => disconnectClient(res));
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
      setImmediate(() => { poller.triggerRefresh().catch(() => {}); });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  app.get('/api/repositories/search', async (req, res) => {
    if (!token()) return res.status(401).json({ error: 'Configure a token first' });
    try {
      const data = await github.searchRepositories(token(), String(req.query.q || ''));
      rateLimit = data.rateLimit;
      res.json(data.search.nodes);
    } catch (error) {
      res.status(502).json({ error: error.message });
    }
  });

  app.post('/api/repositories', async (req, res) => {
    const repo = String(req.body.repository || '').trim();
    if (!/^[^/]+\/[^/]+$/.test(repo)) return res.status(400).json({ error: 'Use owner/repository' });
    db.addRepo(repo);
    res.status(201).json({ repository: repo });
    await poller.triggerRefresh();
  });

  app.delete('/api/repositories/:owner/:name', async (req, res) => {
    db.removeRepo(`${req.params.owner}/${req.params.name}`);
    broadcast();
    res.status(204).end();
  });

  app.post('/api/refresh', (_req, res) => {
    setImmediate(() => { poller.triggerRefresh().catch(() => {}); });
    res.status(202).json({ refreshing: true });
  });

  function disconnectClients() {
    for (const client of [...clients]) {
      disconnectClient(client);
      client.end();
    }
  }

  return { app, db, poller, snapshot, disconnectClients, config: { pollIntervalMs, idlePollIntervalMs, staleAfterMs } };
}
