import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createDashboard } from '../src/server.js';

const flush = () => new Promise(r => setImmediate(r));
function createFakeClock(start = Date.parse('2026-12-09T20:00:00.000Z')) {
  let time = start, nextId = 1;
  const timers = new Map();
  return {
    now: () => time,
    schedule: (fn, delay) => { const id = nextId++; timers.set(id, { id, fn, runAt: time + delay }); return id; },
    cancel: id => timers.delete(id),
    async advance(ms) {
      const target = time + ms;
      for (let next; (next = [...timers.values()].filter(t => t.runAt <= target).sort((a, b) => a.runAt - b.runAt)[0]);) {
        timers.delete(next.id); time = next.runAt; next.fn(); await flush();
      }
      time = target;
    }
  };
}

function memoryDb() {
  const settings = new Map();
  const repos = new Set();
  const prs = new Map();
  return {
    getSetting: k => settings.get(k) ?? null,
    setSetting: (k, v) => settings.set(k, String(v)),
    repos: () => [...repos].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase())),
    addRepo: r => { repos.add(r); },
    removeRepo: r => { repos.delete(r); prs.delete(r); },
    replacePrs: (r, list) => { prs.set(r, list.map(p => ({ ...p }))); },
    allPrs: () => [...prs.keys()].sort().flatMap(r => [...prs.get(r)].sort((a, b) => b.number - a.number).map(p => ({ repo: r, ...p }))),
    close: () => {}
  };
}

const pr = (number, title = `PR #${number}`) => ({
  number, title, url: `https://github.com/acme/repo/pull/${number}`, isDraft: false,
  updatedAt: '2026-12-09T18:00:00Z', baseRefName: 'main', author: { login: 'alice' },
  mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', reviewDecision: 'APPROVED',
  reviewRequests: [], ciState: 'SUCCESS', checks: { total: 1, queued: 0, running: 0 }, unresolvedThreads: 0
});

function connectSse(t, url) {
  const queue = [];
  const waiters = [];
  let buf = '';
  const req = http.get(`${url}/api/events`, res => {
    res.setEncoding('utf8');
    res.on('data', chunk => {
      buf += chunk;
      for (let i; (i = buf.indexOf('\n\n')) !== -1;) {
        const line = buf.slice(0, i).split('\n').find(l => l.startsWith('data: '));
        buf = buf.slice(i + 2);
        if (line) {
          const data = JSON.parse(line.slice(6));
          if (waiters.length) waiters.shift()(data); else queue.push(data);
        }
      }
    });
  });
  req.on('error', () => {});
  const close = () => req.destroy();
  t.after(close);
  return {
    close,
    nextEvent(ms = 2000) {
      if (queue.length) return Promise.resolve(queue.shift());
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('SSE timeout')), ms);
        waiters.push(data => { clearTimeout(timer); resolve(data); });
      });
    }
  };
}

async function waitFor(fn, ms = 1000) {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error('Timed out waiting for condition');
    await new Promise(r => setTimeout(r, 10));
  }
}

async function startServer(t, opts = {}) {
  const clock = createFakeClock(Date.parse('2026-12-09T20:00:00.000Z'));
  const db = opts.db ?? memoryDb();
  const calls = { viewer: 0, fetch: 0, repos: [] };
  const dashboard = createDashboard({
    db,
    secrets: { encrypt: v => v, decrypt: v => v },
    managedToken: 'managedToken' in opts ? opts.managedToken : 'test-token',
    pollIntervalMs: 60_000,
    idlePollIntervalMs: 0,
    staleAfterMs: 60_000,
    ...clock,
    ...opts,
    github: {
      viewer: async () => (++calls.viewer, { viewer: { login: 'insoln' }, rateLimit: { remaining: 4999, limit: 5000 } }),
      fetchPullRequests: async (_tok, repo) => {
        calls.fetch += 1;
        calls.repos.push(repo);
        return { prs: [pr(calls.fetch, `Fresh ${calls.fetch} (${repo})`)], rateLimit: { remaining: 4999 - calls.fetch, limit: 5000 } };
      },
      searchRepositories: async () => ({ search: { nodes: [] }, rateLimit: null }),
      ...opts.github
    }
  });
  const server = await new Promise(resolve => { const s = dashboard.app.listen(0, '127.0.0.1', () => resolve(s)); });
  const url = `http://127.0.0.1:${server.address().port}`;
  dashboard.poller.start();
  t.after(() => dashboard.close(server, { forceConnections: true }));
  const json = (p, init) => fetch(`${url}${p}`, { headers: { 'Content-Type': 'application/json' }, ...init });
  return { url, db, clock, calls, dashboard, json, health: () => json('/health').then(r => r.json()) };
}

test('serves cached state on SSE connect, refreshes when stale, pauses on disconnect, and skips fresh reconnect', async t => {
  const db = memoryDb();
  const staleIso = '2026-12-09T19:55:00.000Z';
  db.addRepo('acme/repo');
  db.replacePrs('acme/repo', [pr(99, 'Cached PR')]);
  db.setSetting('last_update', staleIso);

  const { url, clock, calls, dashboard, health } = await startServer(t, { db });

  await clock.advance(600_000);
  assert.equal(calls.fetch, 0);
  assert.deepEqual(await health(), { ok: true, configured: true, lastUpdate: staleIso, refreshing: false, clients: 0, polling: 'paused' });

  const c1 = connectSse(t, url);
  const first = await c1.nextEvent();
  assert.equal(first.repos['acme/repo'][0].title, 'Cached PR');
  assert.equal(first.lastUpdate, staleIso);

  const refreshed = await c1.nextEvent();
  assert.equal(refreshed.repos['acme/repo'][0].title, 'Fresh 1 (acme/repo)');
  assert.equal(calls.fetch, 1);
  assert.equal(db.getSetting('last_update'), new Date(clock.now()).toISOString());
  assert.equal((await health()).polling, 'active');

  c1.close();
  await waitFor(() => dashboard.poller.clientCount() === 0);
  assert.equal(dashboard.poller.mode(), 'paused');
  await clock.advance(10_000);
  assert.equal(calls.fetch, 1);

  const c2 = connectSse(t, url);
  const cached = await c2.nextEvent();
  assert.equal(cached.repos['acme/repo'][0].number, 1);
  await flush();
  assert.equal(calls.fetch, 1);
});

test('supports IDLE_POLL_INTERVAL_MS and manual POST /api/refresh deterministically', async t => {
  const db = memoryDb();
  db.addRepo('acme/repo');
  const { clock, calls, health, json } = await startServer(t, { db, idlePollIntervalMs: 300_000 });

  assert.equal((await health()).polling, 'idle');
  await clock.advance(299_999);
  assert.equal(calls.fetch, 0);
  await clock.advance(1);
  assert.equal(calls.fetch, 1);

  const res = await json('/api/refresh', { method: 'POST' });
  assert.equal(res.status, 202);
  await waitFor(() => calls.fetch === 2);
});

test('does not bump last_update when all repo fetches fail, and preserves error reporting', async t => {
  const db = memoryDb();
  const staleIso = '2026-12-09T19:00:00.000Z';
  db.addRepo('acme/repo');
  db.setSetting('last_update', staleIso);
  db.setSetting('viewer_login', 'insoln');

  const { url, health } = await startServer(t, {
    db,
    github: { fetchPullRequests: async () => { throw new Error('rate limit'); } }
  });
  const client = connectSse(t, url);
  await client.nextEvent();
  const errEvent = await client.nextEvent();
  assert.equal(errEvent.lastError, 'acme/repo: rate limit');
  assert.equal(errEvent.lastUpdate, staleIso);
  assert.equal(db.getSetting('last_update'), staleIso);
  assert.equal((await health()).refreshing, false);
});

test('handles unconfigured token, POST /api/token, and queued POST /api/repositories during in-flight refresh', async t => {
  const { url, db, calls, json, health } = await startServer(t, { managedToken: '' });
  assert.equal((await health()).configured, false);
  const client = connectSse(t, url);
  assert.equal((await client.nextEvent()).configured, false);
  await flush();
  assert.equal(calls.fetch, 0);

  db.addRepo('acme/one');
  const tokRes = await json('/api/token', { method: 'POST', body: JSON.stringify({ token: 'ghp_123' }) });
  assert.equal(tokRes.status, 200);
  const afterToken = await client.nextEvent();
  assert.equal(afterToken.repos['acme/one'][0].number, 1);

  // Add a second repo while a slow refresh is in flight -> follow-up refresh fetches it
  let releaseSlow;
  const slow = await startServer(t, {
    db: (() => { const d = memoryDb(); d.addRepo('acme/one'); return d; })(),
    github: {
      fetchPullRequests: async (_tok, repo) => {
        if (repo === 'acme/one' && !releaseSlow) await new Promise(r => { releaseSlow = r; });
        return { prs: [pr(1, repo)], rateLimit: { remaining: 4990, limit: 5000 } };
      }
    }
  });
  const slowClient = connectSse(t, slow.url);
  await slowClient.nextEvent();
  await waitFor(() => Boolean(releaseSlow));
  assert.equal((await slow.json('/api/repositories', { method: 'POST', body: JSON.stringify({ repository: 'acme/two' }) })).status, 201);
  releaseSlow();
  await slowClient.nextEvent();
  const withTwo = await slowClient.nextEvent();
  assert.equal(withTwo.repos['acme/two'][0].title, 'acme/two');
  assert.equal((await slow.json('/api/repositories/acme/two', { method: 'DELETE' })).status, 204);
  assert.equal((await slowClient.nextEvent()).repos['acme/two'], undefined);
});

test('fetches repositories with bounded concurrency and skips repos deleted mid-refresh', async t => {
  const db = memoryDb();
  for (const name of ['acme/a', 'acme/b', 'acme/c', 'acme/d', 'acme/e']) db.addRepo(name);

  let inFlight = 0;
  let maxInFlight = 0;
  const fetched = [];
  const gates = new Map();

  const { json, dashboard } = await startServer(t, {
    db,
    concurrency: 2,
    github: {
      fetchPullRequests: async (_tok, repo) => {
        fetched.push(repo);
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise(resolve => { gates.set(repo, resolve); });
        inFlight -= 1;
        return { prs: [pr(1, repo)], rateLimit: { remaining: 4990, limit: 5000 } };
      }
    }
  });

  const refreshPromise = dashboard.poller.triggerRefresh();
  await waitFor(() => gates.size === 2);
  assert.equal(maxInFlight, 2);

  // Delete acme/e before it gets picked up by the worker pool
  assert.equal((await json('/api/repositories/acme/e', { method: 'DELETE' })).status, 204);

  // Release all active and subsequent fetches as they arrive
  const releaseLoop = setInterval(() => {
    for (const [repo, resolve] of [...gates]) {
      gates.delete(repo);
      resolve();
    }
  }, 5);
  try {
    await refreshPromise;
  } finally {
    clearInterval(releaseLoop);
  }

  assert.equal(maxInFlight, 2);
  assert.equal(fetched.includes('acme/e'), false);
  assert.deepEqual(fetched.sort(), ['acme/a', 'acme/b', 'acme/c', 'acme/d']);
});

test('preserves multiple per-repo errors in repoErrors alongside lastError summary', async t => {
  const db = memoryDb();
  db.addRepo('acme/bad-1');
  db.addRepo('acme/bad-2');
  db.addRepo('acme/good');

  const { url, json } = await startServer(t, {
    db,
    github: {
      fetchPullRequests: async (_tok, repo) => {
        if (repo === 'acme/bad-1') throw new Error('403 forbidden');
        if (repo === 'acme/bad-2') throw new Error('502 gateway');
        return { prs: [pr(7, 'Healthy')], rateLimit: { remaining: 4995, limit: 5000 } };
      }
    }
  });

  const client = connectSse(t, url);
  await client.nextEvent();
  const state = await client.nextEvent();

  assert.deepEqual(state.repoErrors, {
    'acme/bad-1': '403 forbidden',
    'acme/bad-2': '502 gateway'
  });
  assert.equal(state.lastError, 'acme/bad-1: 403 forbidden; acme/bad-2: 502 gateway');
  assert.equal(state.repos['acme/good'][0].title, 'Healthy');

  // Deleting a failing repo clears its error from repoErrors and lastError
  assert.equal((await json('/api/repositories/acme/bad-1', { method: 'DELETE' })).status, 204);
  const afterDelete = await client.nextEvent();
  assert.deepEqual(afterDelete.repoErrors, { 'acme/bad-2': '502 gateway' });
  assert.equal(afterDelete.lastError, 'acme/bad-2: 502 gateway');
});

test('backs off polling until resetAt when GitHub rateLimit.remaining reaches 0', async t => {
  const db = memoryDb();
  db.addRepo('acme/repo');
  const startMs = Date.parse('2026-12-09T20:00:00.000Z');
  const resetAt = new Date(startMs + 300_000).toISOString();

  let calls = 0;
  const { url, clock } = await startServer(t, {
    db,
    github: {
      fetchPullRequests: async () => {
        calls += 1;
        return {
          prs: [pr(calls)],
          rateLimit: calls === 1
            ? { remaining: 0, limit: 5000, resetAt }
            : { remaining: 5000, limit: 5000 }
        };
      }
    }
  });

  const client = connectSse(t, url);
  await client.nextEvent();
  await client.nextEvent();
  assert.equal(calls, 1);

  await clock.advance(299_999);
  assert.equal(calls, 1);
  await clock.advance(1);
  await waitFor(() => calls === 2);
  assert.equal(calls, 2);
});

test('SSE sends X-Accel-Buffering header, enforces maxClients cap with 503, and deduplicates identical broadcasts', async t => {
  const db = memoryDb();
  db.addRepo('acme/repo');
  db.setSetting('viewer_login', 'insoln');

  let prTitle = 'Unchanged';
  let eventsSeen = 0;
  const { url, dashboard } = await startServer(t, {
    db,
    maxClients: 2,
    sseHeartbeatMs: 30,
    github: {
      fetchPullRequests: async () => ({
        prs: [pr(1, prTitle)],
        rateLimit: { remaining: 4999, limit: 5000 }
      })
    }
  });

  // Verify headers and heartbeat on raw SSE response
  let headers;
  let sawPing = false;
  let buf = '';
  const rawReq = http.get(`${url}/api/events`, res => {
    headers = res.headers;
    res.setEncoding('utf8');
    res.on('data', chunk => {
      buf += chunk;
      for (let i; (i = buf.indexOf('\n\n')) !== -1;) {
        const frame = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (frame === ': ping') sawPing = true;
        else if (frame.startsWith('data: ')) eventsSeen += 1;
      }
    });
  });
  rawReq.on('error', () => {});
  t.after(() => rawReq.destroy());

  await waitFor(() => Boolean(headers) && eventsSeen === 2);
  assert.equal(headers['x-accel-buffering'], 'no');
  await waitFor(() => sawPing, 500);

  // Second client connects (fills cap of 2)
  const c2 = connectSse(t, url);
  await c2.nextEvent();

  // Third client is rejected with 503
  const capped = await fetch(`${url}/api/events`);
  assert.equal(capped.status, 503);
  assert.deepEqual(await capped.json(), { error: 'Too many active event streams' });

  // Deduplication: identical refresh payload does not emit another SSE event
  const countBefore = eventsSeen;
  await dashboard.poller.triggerRefresh();
  await new Promise(r => setTimeout(r, 40));
  assert.equal(eventsSeen, countBefore);

  // Changed payload DOES emit a new SSE event
  prTitle = 'Changed';
  await dashboard.poller.triggerRefresh();
  await waitFor(() => eventsSeen === countBefore + 1);
  assert.equal(eventsSeen, countBefore + 1);
});

test('/health returns 503 when database ping fails', async t => {
  const db = {
    ...memoryDb(),
    ping: () => { throw new Error('disk I/O error'); }
  };
  const { json } = await startServer(t, { db });
  const res = await json('/health');
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), { ok: false, error: 'Database unavailable' });
});

test('close() enforces bounded shutdownTimeoutMs on lingering connections', async t => {
  const db = memoryDb();
  const dashboard = createDashboard({
    db,
    secrets: { encrypt: v => v, decrypt: v => v },
    managedToken: 'test-token',
    github: {
      viewer: async () => ({ viewer: { login: 'insoln' }, rateLimit: null }),
      fetchPullRequests: async () => ({ prs: [], rateLimit: null }),
      searchRepositories: async () => ({ search: { nodes: [] }, rateLimit: null })
    }
  });
  dashboard.app.get('/hang', (_req, res) => { res.writeHead(200); res.write('open'); });
  const server = await new Promise(resolve => { const s = dashboard.app.listen(0, '127.0.0.1', () => resolve(s)); });
  const port = server.address().port;

  let connected = false;
  const req = http.get(`http://127.0.0.1:${port}/hang`, res => {
    res.on('data', () => { connected = true; });
    res.on('error', () => {});
  });
  req.on('error', () => {});
  t.after(() => req.destroy());

  await waitFor(() => connected);
  const startedAt = Date.now();
  await dashboard.close(server, { shutdownTimeoutMs: 40 });
  assert.ok(Date.now() - startedAt < 1000);
});
