import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createDashboard, parsePort } from '../src/server.js';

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

test('sets security headers and disables x-powered-by on responses', async t => {
  const { url } = await startServer(t);
  for (const route of ['/health', '/api/state', '/']) {
    const res = await fetch(`${url}${route}`);
    assert.equal(res.headers.get('x-powered-by'), null, `${route}: x-powered-by`);
    assert.equal(
      res.headers.get('content-security-policy'),
      "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; object-src 'none'",
      `${route}: CSP`
    );
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff', `${route}: nosniff`);
    assert.equal(res.headers.get('x-frame-options'), 'DENY', `${route}: X-Frame-Options`);
    assert.equal(res.headers.get('referrer-policy'), 'no-referrer', `${route}: Referrer-Policy`);
  }
});

test('enforces CSRF checks on mutating /api/* routes while allowing same-origin requests', async t => {
  const { url } = await startServer(t, { managedToken: '' });

  // Sec-Fetch-Site: cross-site blocked on POST and DELETE
  const crossSitePost = await fetch(`${url}/api/refresh`, {
    method: 'POST',
    headers: { 'Sec-Fetch-Site': 'cross-site' }
  });
  assert.equal(crossSitePost.status, 403);
  assert.deepEqual(await crossSitePost.json(), { error: 'Cross-site request blocked' });

  const crossSiteDelete = await fetch(`${url}/api/repositories/acme/repo`, {
    method: 'DELETE',
    headers: { 'Sec-Fetch-Site': 'cross-site' }
  });
  assert.equal(crossSiteDelete.status, 403);
  assert.deepEqual(await crossSiteDelete.json(), { error: 'Cross-site request blocked' });

  // Mismatched or invalid Origin blocked
  for (const origin of ['https://evil.example', 'http://127.0.0.1:1', 'null']) {
    const res = await fetch(`${url}/api/repositories`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin },
      body: JSON.stringify({ repository: 'acme/repo' })
    });
    assert.equal(res.status, 403, `Origin ${origin}`);
    assert.deepEqual(await res.json(), { error: 'Cross-site request blocked' });
  }

  // Same-origin POST and DELETE succeed
  const sameOriginAdd = await fetch(`${url}/api/repositories`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: url, 'Sec-Fetch-Site': 'same-origin' },
    body: JSON.stringify({ repository: 'acme/repo' })
  });
  assert.equal(sameOriginAdd.status, 201);

  const sameOriginDel = await fetch(`${url}/api/repositories/acme/repo`, {
    method: 'DELETE',
    headers: { Origin: url, 'Sec-Fetch-Site': 'same-origin' }
  });
  assert.equal(sameOriginDel.status, 204);
});

test('returns JSON 400/413 for malformed, missing, or oversized bodies and validates repository names', async t => {
  const { url, json } = await startServer(t, { managedToken: '' });

  // Malformed JSON -> 400 JSON (not 500 HTML)
  const badJson = await fetch(`${url}/api/repositories`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{"repository":'
  });
  assert.equal(badJson.status, 400);
  assert.match(badJson.headers.get('content-type') || '', /application\/json/);
  assert.deepEqual(await badJson.json(), { error: 'Invalid JSON body' });

  // Oversized JSON (> 32kb) -> 413 JSON
  const tooLarge = await fetch(`${url}/api/repositories`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ repository: 'a'.repeat(40_000) })
  });
  assert.equal(tooLarge.status, 413);
  assert.match(tooLarge.headers.get('content-type') || '', /application\/json/);

  // Missing body (no Content-Type) -> 400 JSON without TypeError
  const missingRepo = await fetch(`${url}/api/repositories`, { method: 'POST' });
  assert.equal(missingRepo.status, 400);
  assert.deepEqual(await missingRepo.json(), { error: 'Use owner/repository' });

  const missingToken = await fetch(`${url}/api/token`, { method: 'POST' });
  assert.equal(missingToken.status, 400);
  assert.deepEqual(await missingToken.json(), { error: 'Token is required' });

  // Strict repository validation
  for (const invalid of [
    '',
    'onlyowner',
    '/onlyname',
    'acme/',
    './repo',
    '../repo',
    'acme/.',
    'acme/..',
    'acme/repo/extra',
    'acme/repo?x=1',
    'acme/bad repo',
    'acme/repo#hash'
  ]) {
    const res = await json('/api/repositories', {
      method: 'POST',
      body: JSON.stringify({ repository: invalid })
    });
    assert.equal(res.status, 400, `Expected 400 for ${JSON.stringify(invalid)}`);
    assert.deepEqual(await res.json(), { error: 'Use owner/repository' });
  }

  const valid = await json('/api/repositories', {
    method: 'POST',
    body: JSON.stringify({ repository: 'acme-org/my_repo.js' })
  });
  assert.equal(valid.status, 201);
  assert.deepEqual(await valid.json(), { repository: 'acme-org/my_repo.js' });
});

test('returns 409 on POST /api/token when managedToken is configured', async t => {
  const { json } = await startServer(t, { managedToken: 'ghp_managed_secret' });
  const res = await json('/api/token', {
    method: 'POST',
    body: JSON.stringify({ token: 'ghp_override_attempt' })
  });
  assert.equal(res.status, 409);
  const body = await res.json();
  assert.equal(body.error, 'Token is managed by the deployment');
  assert.equal(JSON.stringify(body).includes('ghp_managed_secret'), false);
});

test('caches decrypted persisted token, logs decrypt failure once, and invalidates cache on POST /api/token', async t => {
  const db = memoryDb();
  db.setSetting('github_token', 'corrupted-ciphertext');

  let decryptCalls = 0;
  const warnings = [];
  const origError = console.error;
  console.error = (...args) => { warnings.push(args.join(' ')); };
  t.after(() => { console.error = origError; });

  const { health, json } = await startServer(t, {
    db,
    managedToken: '',
    secrets: {
      encrypt: v => `enc:${v}`,
      decrypt: v => {
        decryptCalls += 1;
        if (!v.startsWith('enc:')) throw new Error('corrupt payload');
        return v.slice(4);
      }
    }
  });

  // Multiple reads hit the cache and only log the decrypt error once
  assert.equal((await health()).configured, false);
  assert.equal((await health()).configured, false);
  assert.equal(decryptCalls, 1);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /corrupt payload/);

  // Saving a valid token invalidates the cache; subsequent reads decrypt once and cache
  const save = await json('/api/token', { method: 'POST', body: JSON.stringify({ token: 'ghp_valid' }) });
  assert.equal(save.status, 200);
  assert.equal((await health()).configured, true);
  assert.equal((await health()).configured, true);
  assert.equal(decryptCalls, 2);
});

test('parsePort validates port range and falls back to 4177 on invalid input', () => {
  assert.equal(parsePort(undefined), 4177);
  assert.equal(parsePort(''), 4177);
  assert.equal(parsePort('abc'), 4177);
  assert.equal(parsePort('0'), 4177);
  assert.equal(parsePort('-1'), 4177);
  assert.equal(parsePort('65536'), 4177);
  assert.equal(parsePort('8080.5'), 4177);
  assert.equal(parsePort('Infinity'), 4177);
  assert.equal(parsePort('1'), 1);
  assert.equal(parsePort(' 8080 '), 8080);
  assert.equal(parsePort('65535'), 65535);
});
