import test from 'node:test';
import assert from 'node:assert/strict';
import { createDashboard } from '../src/app.js';

function createMemoryDb() {
  const settings = new Map();
  const repoSet = new Set();
  const prsByRepo = new Map();
  return {
    getSetting: key => settings.get(key) ?? null,
    setSetting: (key, value) => settings.set(key, String(value)),
    repos: () => [...repoSet].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase())),
    addRepo: repo => { repoSet.add(repo); },
    removeRepo: repo => { repoSet.delete(repo); prsByRepo.delete(repo); },
    replacePrs: (repo, prs) => { prsByRepo.set(repo, prs.map(pr => ({ ...pr }))); },
    allPrs: () => {
      const list = [];
      for (const repo of [...prsByRepo.keys()].sort()) {
        const prs = [...(prsByRepo.get(repo) || [])].sort((a, b) => b.number - a.number);
        for (const pr of prs) list.push({ repo, ...pr });
      }
      return list;
    },
    close: () => {}
  };
}

const noopSecrets = {
  encrypt: v => v,
  decrypt: v => v
};

function makePr(number, title = `PR #${number}`) {
  return {
    number,
    title,
    url: `https://github.com/acme/repo/pull/${number}`,
    isDraft: false,
    updatedAt: '2026-12-09T18:00:00Z',
    createdAt: '2026-12-09T17:00:00Z',
    headRefOid: `sha-${number}`,
    baseRefName: 'main',
    author: { login: 'alice', avatarUrl: 'https://example.com/a.png' },
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    reviewDecision: 'APPROVED',
    reviewRequests: [],
    ciState: 'SUCCESS',
    checks: { total: 1, queued: 0, running: 0 },
    unresolvedThreads: 0
  };
}

function connectSse(baseUrl) {
  const controller = new AbortController();
  const events = [];
  const waiters = [];
  let buffer = '';

  const ready = fetch(`${baseUrl}/api/events`, { signal: controller.signal }).then(async res => {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    (async () => {
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let idx;
          while ((idx = buffer.indexOf('\n\n')) !== -1) {
            const frame = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 2);
            const line = frame.split('\n').find(l => l.startsWith('data: '));
            if (line) {
              const payload = JSON.parse(line.slice(6));
              if (waiters.length) waiters.shift()(payload);
              else events.push(payload);
            }
          }
        }
      } catch {
        // Closed via AbortController
      }
    })();
  });

  return {
    async nextEvent(timeoutMs = 2000) {
      await ready;
      if (events.length) return events.shift();
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Timed out waiting for SSE event')), timeoutMs);
        waiters.push(payload => {
          clearTimeout(timer);
          resolve(payload);
        });
      });
    },
    close() {
      controller.abort();
    }
  };
}

async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(r => setTimeout(r, 15));
  }
  throw new Error('Timed out waiting for condition');
}

test('serves cached state immediately on SSE connect, refreshes when stale, and pauses when idle', async () => {
  const db = createMemoryDb();
  let nowMs = Date.parse('2026-12-09T20:00:00.000Z');
  const staleIso = new Date(nowMs - 300_000).toISOString();
  db.addRepo('acme/repo');
  db.replacePrs('acme/repo', [makePr(99, 'Cached PR')]);
  db.setSetting('last_update', staleIso);

  let fetchCalls = 0;
  let viewerCalls = 0;

  const dashboard = createDashboard({
    db,
    secrets: noopSecrets,
    managedToken: 'test-token',
    pollIntervalMs: 120,
    idlePollIntervalMs: 0,
    staleAfterMs: 60_000,
    now: () => nowMs,
    github: {
      viewer: async () => {
        viewerCalls += 1;
        return { viewer: { login: 'insoln' }, rateLimit: { remaining: 4999, limit: 5000, resetAt: '2026-12-09T21:00:00Z' } };
      },
      fetchPullRequests: async (_token, repo) => {
        fetchCalls += 1;
        return {
          prs: [makePr(fetchCalls, `Fresh PR ${fetchCalls} (${repo})`)],
          rateLimit: { remaining: 4999 - fetchCalls, limit: 5000, resetAt: '2026-12-09T21:00:00Z' }
        };
      },
      searchRepositories: async () => ({ search: { nodes: [] }, rateLimit: null })
    }
  });

  const server = await new Promise(resolve => {
    const s = dashboard.app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  dashboard.poller.start();

  try {
    // 1. While idle (0 clients), no background GraphQL calls happen
    await new Promise(r => setTimeout(r, 250));
    assert.equal(fetchCalls, 0);
    assert.equal(viewerCalls, 0);

    const idleHealth = await fetch(`${baseUrl}/health`).then(r => r.json());
    assert.equal(idleHealth.clients, 0);
    assert.equal(idleHealth.polling, 'paused');
    assert.equal(idleHealth.lastUpdate, staleIso);

    // 2. First SSE client connects -> receives cached PR immediately, then fresh PR after background refresh
    const client1 = connectSse(baseUrl);
    const firstEvent = await client1.nextEvent();
    assert.equal(firstEvent.repos['acme/repo'][0].title, 'Cached PR');
    assert.equal(firstEvent.lastUpdate, staleIso);

    const refreshedEvent = await client1.nextEvent();
    assert.equal(refreshedEvent.repos['acme/repo'][0].title, 'Fresh PR 1 (acme/repo)');
    assert.equal(fetchCalls, 1);
    assert.equal(viewerCalls, 1);
    assert.equal(db.getSetting('last_update'), new Date(nowMs).toISOString());

    const activeHealth = await fetch(`${baseUrl}/health`).then(r => r.json());
    assert.equal(activeHealth.clients, 1);
    assert.equal(activeHealth.polling, 'active');

    // 3. Disconnect client -> server returns to paused and stops polling
    client1.close();
    await waitFor(() => dashboard.poller.clientCount() === 0);
    const callsAtDisconnect = fetchCalls;
    await new Promise(r => setTimeout(r, 280));
    assert.equal(fetchCalls, callsAtDisconnect);
    assert.equal(dashboard.poller.mode(), 'paused');

    // 4. Reconnect while data is fresh (< STALE_AFTER_MS) -> receives cached state without immediate refresh
    nowMs += 10_000;
    const client2 = connectSse(baseUrl);
    const cachedEvent = await client2.nextEvent();
    assert.equal(cachedEvent.repos['acme/repo'][0].number, callsAtDisconnect);
    await new Promise(r => setTimeout(r, 40));
    assert.equal(fetchCalls, callsAtDisconnect);

    client2.close();
    await waitFor(() => dashboard.poller.clientCount() === 0);
  } finally {
    dashboard.poller.stop();
    dashboard.disconnectClients();
    const closed = new Promise(resolve => server.close(resolve));
    server.closeAllConnections?.();
    await closed;
    dashboard.db.close();
  }
});

test('supports IDLE_POLL_INTERVAL_MS when configured for periodic background refresh', async () => {
  const db = createMemoryDb();
  db.addRepo('acme/repo');
  let fetchCalls = 0;

  const dashboard = createDashboard({
    db,
    secrets: noopSecrets,
    managedToken: 'test-token',
    pollIntervalMs: 50,
    idlePollIntervalMs: 80,
    staleAfterMs: 50,
    github: {
      viewer: async () => ({ viewer: { login: 'insoln' }, rateLimit: { remaining: 4999, limit: 5000, resetAt: '2026-12-09T21:00:00Z' } }),
      fetchPullRequests: async () => {
        fetchCalls += 1;
        return { prs: [makePr(fetchCalls)], rateLimit: { remaining: 4998, limit: 5000, resetAt: '2026-12-09T21:00:00Z' } };
      },
      searchRepositories: async () => ({ search: { nodes: [] }, rateLimit: null })
    }
  });

  const server = await new Promise(resolve => {
    const s = dashboard.app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  dashboard.poller.start();

  try {
    const health = await fetch(`${baseUrl}/health`).then(r => r.json());
    assert.equal(health.polling, 'idle');
    assert.equal(fetchCalls, 0);

    await waitFor(() => fetchCalls >= 1, 1000);
    assert.ok(fetchCalls >= 1);
  } finally {
    dashboard.poller.stop();
    dashboard.disconnectClients();
    const closed = new Promise(resolve => server.close(resolve));
    server.closeAllConnections?.();
    await closed;
    dashboard.db.close();
  }
});

test('manual POST /api/refresh triggers refresh even when idle', async () => {
  const db = createMemoryDb();
  db.addRepo('acme/repo');
  let fetchCalls = 0;

  const dashboard = createDashboard({
    db,
    secrets: noopSecrets,
    managedToken: 'test-token',
    pollIntervalMs: 60_000,
    idlePollIntervalMs: 0,
    staleAfterMs: 60_000,
    github: {
      viewer: async () => ({ viewer: { login: 'insoln' }, rateLimit: { remaining: 4999, limit: 5000, resetAt: '2026-12-09T21:00:00Z' } }),
      fetchPullRequests: async () => {
        fetchCalls += 1;
        return { prs: [makePr(fetchCalls)], rateLimit: { remaining: 4998, limit: 5000, resetAt: '2026-12-09T21:00:00Z' } };
      },
      searchRepositories: async () => ({ search: { nodes: [] }, rateLimit: null })
    }
  });

  const server = await new Promise(resolve => {
    const s = dashboard.app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  dashboard.poller.start();

  try {
    const res = await fetch(`${baseUrl}/api/refresh`, { method: 'POST' });
    assert.equal(res.status, 202);
    await waitFor(() => fetchCalls === 1, 1000);
    assert.equal(dashboard.poller.mode(), 'paused');
  } finally {
    dashboard.poller.stop();
    dashboard.disconnectClients();
    const closed = new Promise(resolve => server.close(resolve));
    server.closeAllConnections?.();
    await closed;
    dashboard.db.close();
  }
});
