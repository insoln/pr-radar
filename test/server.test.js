import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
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

const rawReq = (url, { method = 'POST', path: p = '/api/refresh', headers = {}, body = '' } = {}) => new Promise((resolve, reject) => {
  const { hostname, port } = new URL(url);
  const req = http.request({ hostname, port, path: p, method, headers }, res => {
    let data = ''; res.setEncoding('utf8'); res.on('data', c => { data += c; });
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
  });
  req.on('error', reject); req.end(body);
});

test('sets security headers, disables x-powered-by, and creates fresh dataDir with 0o700', async t => {
  const { url } = await startServer(t);
  const expected = {
    'x-powered-by': null, 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer',
    'content-security-policy': "default-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; object-src 'none'"
  };
  for (const route of ['/health', '/api/state', '/']) {
    const res = await fetch(`${url}${route}`);
    for (const [k, v] of Object.entries(expected)) assert.equal(res.headers.get(k), v, `${route}: ${k}`);
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-radar-srv-')), dataDir = path.join(tmp, 'data');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const fresh = createDashboard({ dataDir, env: {}, db: memoryDb() });
  t.after(() => fresh.close());
  if (process.platform !== 'win32') assert.equal(fs.statSync(dataDir).mode & 0o777, 0o700);
});

test('enforces CSRF checks on mutating /api/* routes while allowing same-origin requests', async t => {
  const { url } = await startServer(t, { managedToken: '' });
  for (const [method, p, headers] of [
    ['POST', '/api/refresh', { 'Sec-Fetch-Site': 'cross-site' }],
    ['POST', '/api/refresh', { 'Sec-Fetch-Site': 'same-site' }],
    ['DELETE', '/api/repositories/acme/repo', { 'Sec-Fetch-Site': 'cross-site' }],
    ['POST', '/api/refresh', { Origin: '' }],
    ['POST', '/api/refresh', { Origin: 'null' }],
    ['POST', '/api/refresh', { Origin: 'https://evil.example' }],
    ['POST', '/api/refresh', { Origin: 'http://127.0.0.1:1' }],
    ['POST', '/api/refresh', { Origin: 'ftp://127.0.0.1' }],
    ['POST', '/api/refresh', { Host: 'example.com:443', Origin: 'http://example.com' }]
  ]) {
    const res = await rawReq(url, { method, path: p, headers });
    assert.equal(res.status, 403, `${method} ${p} ${JSON.stringify(headers)}`);
    assert.deepEqual(JSON.parse(res.body), { error: 'Cross-site request blocked' });
  }
  for (const [opts, expected] of [
    [{ headers: { Host: 'example.com:443', Origin: 'https://example.com' } }, 202],
    [{ path: '/api/repositories', headers: { 'Content-Type': 'application/json', Origin: url, 'Sec-Fetch-Site': 'same-origin' }, body: '{"repository":"acme/repo"}' }, 201],
    [{ method: 'DELETE', path: '/api/repositories/acme/repo', headers: { Origin: url, 'Sec-Fetch-Site': 'same-origin' } }, 204]
  ]) assert.equal((await rawReq(url, opts)).status, expected);
});

test('returns JSON 400/413 for malformed, missing, or oversized bodies and validates repository names', async t => {
  const { url, json } = await startServer(t, { managedToken: '' });
  for (const [p, init, status, error] of [
    ['/api/repositories', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"repository":' }, 400, 'Invalid JSON body'],
    ['/api/repositories', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ repository: 'a'.repeat(40_000) }) }, 413, 'Request body too large'],
    ['/api/repositories', { method: 'POST' }, 400, 'Use owner/repository'],
    ['/api/token', { method: 'POST' }, 400, 'Token is required']
  ]) {
    const res = await fetch(`${url}${p}`, init);
    assert.equal(res.status, status);
    assert.match(res.headers.get('content-type') || '', /application\/json/);
    assert.deepEqual(await res.json(), { error });
  }
  const longOwner = `${'a'.repeat(40)}/repo`, longName = `acme/${'a'.repeat(101)}`;
  for (const bad of ['', 'onlyowner', '/onlyname', 'acme/', './repo', '../repo', 'acme/.', 'acme/..', 'acme/repo/extra', 'acme/repo?x=1', 'acme/bad repo', 'acme/repo#hash', longOwner, longName]) {
    assert.equal((await json('/api/repositories', { method: 'POST', body: JSON.stringify({ repository: bad }) })).status, 400, `POST ${bad}`);
  }
  for (const bad of ['%2e/repo', '%2e%2e/repo', 'acme/%2e', 'acme/%2e%2e', 'acme/bad%20repo', longOwner, longName]) {
    assert.equal((await rawReq(url, { method: 'DELETE', path: `/api/repositories/${bad}` })).status, 400, `DELETE ${bad}`);
  }
  const valid = await json('/api/repositories', { method: 'POST', body: JSON.stringify({ repository: 'acme-org/my_repo.js' }) });
  assert.equal(valid.status, 201);
  assert.deepEqual(await valid.json(), { repository: 'acme-org/my_repo.js' });
});

test('returns 409 on POST /api/token when managedToken is configured', async t => {
  const { json } = await startServer(t, { managedToken: 'ghp_managed_secret' });
  const res = await json('/api/token', { method: 'POST', body: JSON.stringify({ token: 'ghp_override_attempt' }) });
  const body = await res.json();
  assert.equal(res.status, 409);
  assert.equal(body.error, 'Token is managed by the deployment');
  assert.equal(JSON.stringify(body).includes('ghp_managed_secret'), false);
});

test('caches decrypted persisted token by ciphertext, logs decrypt failure once, and reflects updates', async t => {
  const db = memoryDb();
  db.setSetting('github_token', 'corrupted-ciphertext');
  let decryptCalls = 0;
  const errMock = t.mock.method(console, 'error', () => {});
  const { health, json } = await startServer(t, {
    db, managedToken: '',
    secrets: { encrypt: v => `enc:${v}`, decrypt: v => { decryptCalls += 1; if (!v.startsWith('enc:')) throw new Error('corrupt payload'); return v.slice(4); } }
  });
  assert.equal((await health()).configured, false);
  assert.equal((await health()).configured, false);
  assert.equal(decryptCalls, 1);
  assert.equal(errMock.mock.callCount(), 1);
  assert.match(String(errMock.mock.calls[0].arguments[0]), /corrupt payload/);
  assert.equal((await json('/api/token', { method: 'POST', body: JSON.stringify({ token: 'ghp_valid' }) })).status, 200);
  assert.equal((await health()).configured, true);
  assert.equal((await health()).configured, true);
  assert.equal(decryptCalls, 2);
  db.setSetting('github_token', 'enc:ghp_external');
  assert.equal((await health()).configured, true);
  assert.equal(decryptCalls, 3);
});

test('parsePort validates port range and falls back to 4177 on invalid input', () => {
  for (const [input, expected] of [[undefined, 4177], ['', 4177], ['abc', 4177], ['0', 4177], ['-1', 4177], ['65536', 4177], ['8080.5', 4177], ['Infinity', 4177], ['1', 1], [' 8080 ', 8080], ['65535', 65535]]) {
    assert.equal(parsePort(input), expected, String(input));
  }
});
