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

test('snapshot exposes review, tokenManaged, refreshing, and respects STALE_PR_HOURS', async t => {
  const db = memoryDb();
  db.addRepo('acme/repo');
  db.setSetting('viewer_login', 'insoln');
  db.setSetting('last_update', '2026-12-09T20:00:00.000Z');
  db.replacePrs('acme/repo', [
    { ...pr(10, 'Needs my review'), reviewDecision: 'REVIEW_REQUIRED', reviewRequests: [{ type: 'user', login: 'insoln' }] },
    { ...pr(11, 'Three hours old'), updatedAt: '2026-12-09T17:00:00.000Z' }
  ]);

  let releaseRefresh;
  const managed = await startServer(t, {
    db,
    env: { STALE_PR_HOURS: '2' },
    github: {
      fetchPullRequests: async () => {
        await new Promise(r => { releaseRefresh = r; });
        return { prs: [pr(11, 'Three hours old')], rateLimit: { remaining: 4998, limit: 5000 } };
      }
    }
  });

  const initial = await managed.json('/api/state').then(r => r.json());
  assert.equal(initial.tokenManaged, true);
  assert.equal(initial.refreshing, false);
  const byNum = Object.fromEntries(initial.repos['acme/repo'].map(item => [item.number, item]));
  assert.deepEqual(byNum[10].review, { level: 'attention', label: 'YOUR REVIEW', title: 'Review requested from @insoln' });
  assert.deepEqual(byNum[11].review, { level: 'ready', label: 'APPROVED', title: 'Required review approved' });
  assert.equal(byNum[11].status.level, 'stale');

  const sse = connectSse(t, managed.url);
  await sse.nextEvent();
  await managed.json('/api/refresh', { method: 'POST' });
  await waitFor(() => Boolean(releaseRefresh));
  assert.equal((await managed.json('/api/state').then(r => r.json())).refreshing, true);
  releaseRefresh();
  const afterRefresh = await sse.nextEvent();
  assert.equal(afterRefresh.refreshing, false);
  assert.equal((await managed.json('/api/state').then(r => r.json())).refreshing, false);

  const fallbackDb = memoryDb();
  fallbackDb.addRepo('acme/repo');
  fallbackDb.setSetting('last_update', '2026-12-09T20:00:00.000Z');
  fallbackDb.replacePrs('acme/repo', [{ ...pr(12, 'Three hours old'), updatedAt: '2026-12-09T17:00:00.000Z' }]);
  const unmanaged = await startServer(t, { db: fallbackDb, managedToken: '', env: { STALE_PR_HOURS: '-3' } });
  const unmanagedState = await unmanaged.json('/api/state').then(r => r.json());
  assert.equal(unmanagedState.tokenManaged, false);
  assert.equal(unmanagedState.repos['acme/repo'][0].status.level, 'ready');
});
