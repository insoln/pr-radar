import test from 'node:test';
import assert from 'node:assert/strict';
import { createPoller, parsePollConfig } from '../src/poller.js';

const flush = () => new Promise(r => setImmediate(r));
function createFakeClock(start = 1_700_000_000_000) {
  let time = start, nextId = 1;
  const timers = new Map();
  return {
    now: () => time,
    schedule: (fn, delay) => { const id = nextId++; timers.set(id, { id, fn, runAt: time + delay, delay }); return id; },
    cancel: id => timers.delete(id),
    pending: () => [...timers.values()].sort((a, b) => a.runAt - b.runAt),
    async advance(ms) {
      const target = time + ms;
      for (let next; (next = [...timers.values()].filter(t => t.runAt <= target).sort((a, b) => a.runAt - b.runAt)[0]);) {
        timers.delete(next.id); time = next.runAt; next.fn(); await flush();
      }
      time = target;
    }
  };
}

function setup(t, opts = {}) {
  const clock = createFakeClock();
  let refreshes = 0;
  const poller = createPoller({
    pollIntervalMs: 60_000,
    idlePollIntervalMs: 0,
    staleAfterMs: 60_000,
    refresh: async () => (++refreshes, true),
    ...clock,
    ...opts
  });
  t.after(() => poller.stop());
  if (opts.autostart !== false) poller.start();
  return { clock, poller, refreshes: () => refreshes };
}

test('parsePollConfig applies defaults, derives STALE_AFTER_MS, accepts zero, and ignores invalid values', () => {
  assert.deepEqual(parsePollConfig({}), { pollIntervalMs: 60_000, idlePollIntervalMs: 0, staleAfterMs: 60_000 });
  assert.deepEqual(parsePollConfig({ POLL_INTERVAL_MS: '120000' }), { pollIntervalMs: 120_000, idlePollIntervalMs: 0, staleAfterMs: 120_000 });
  assert.deepEqual(parsePollConfig({ POLL_INTERVAL_MS: '60000', IDLE_POLL_INTERVAL_MS: '1800000', STALE_AFTER_MS: '0' }), { pollIntervalMs: 60_000, idlePollIntervalMs: 1_800_000, staleAfterMs: 0 });
  assert.deepEqual(parsePollConfig({ POLL_INTERVAL_MS: '0', IDLE_POLL_INTERVAL_MS: '-5', STALE_AFTER_MS: 'abc' }), { pollIntervalMs: 60_000, idlePollIntervalMs: 0, staleAfterMs: 60_000 });
  assert.deepEqual(parsePollConfig({}, { pollIntervalMs: 15_000 }), { pollIntervalMs: 15_000, idlePollIntervalMs: 0, staleAfterMs: 15_000 });
});

test('pauses polling when idle by default (IDLE_POLL_INTERVAL_MS=0)', async t => {
  const { clock, poller, refreshes } = setup(t);
  assert.equal(poller.mode(), 'paused');
  assert.equal(clock.pending().length, 0);
  await clock.advance(3_600_000);
  assert.equal(refreshes(), 0);
});

test('refreshes stale cache on connect, polls actively, and pauses when last client disconnects', async t => {
  const { clock, poller, refreshes } = setup(t);
  assert.equal(poller.onClientConnect(), true);
  assert.equal(poller.mode(), 'active');
  await flush();
  assert.equal(refreshes(), 1);

  await clock.advance(60_000);
  assert.equal(refreshes(), 2);

  await clock.advance(20_000);
  assert.equal(poller.onClientConnect(), false);
  poller.onClientDisconnect();
  assert.equal(poller.mode(), 'active');
  await clock.advance(40_000);
  assert.equal(refreshes(), 3);

  poller.onClientDisconnect();
  poller.onClientDisconnect(); // extra disconnect does not underflow
  assert.equal(poller.mode(), 'paused');
  assert.equal(clock.pending().length, 0);
  await clock.advance(600_000);
  assert.equal(refreshes(), 3);

  assert.equal(poller.onClientConnect(), true);
  await flush();
  assert.equal(refreshes(), 4);
});

test('skips connect refresh when cache is fresh (including ISO timestamps and STALE_AFTER_MS > POLL_INTERVAL_MS)', async t => {
  const fresh = setup(t, { initialLastRefreshAt: new Date(1_700_000_000_000 - 15_000).toISOString() });
  assert.equal(fresh.poller.onClientConnect(), false);
  assert.equal(fresh.clock.pending()[0].delay, 45_000);
  await fresh.clock.advance(44_999);
  assert.equal(fresh.refreshes(), 0);
  await fresh.clock.advance(1);
  assert.equal(fresh.refreshes(), 1);

  const widerStale = setup(t, { staleAfterMs: 120_000, initialLastRefreshAt: 1_700_000_000_000 - 80_000 });
  assert.equal(widerStale.poller.onClientConnect(), false);
  assert.equal(widerStale.clock.pending()[0].delay, 40_000);
});

test('switches smoothly between IDLE_POLL_INTERVAL_MS and active polling', async t => {
  const { clock, poller, refreshes } = setup(t, { idlePollIntervalMs: 1_800_000 });
  assert.equal(poller.mode(), 'idle');
  assert.equal(clock.pending()[0].delay, 1_800_000);

  await clock.advance(1_800_000);
  assert.equal(refreshes(), 1);

  await clock.advance(10_000);
  assert.equal(poller.onClientConnect(), false);
  assert.equal(poller.mode(), 'active');
  assert.equal(clock.pending()[0].delay, 50_000);

  await clock.advance(20_000);
  poller.onClientDisconnect();
  assert.equal(poller.mode(), 'idle');
  assert.equal(clock.pending()[0].delay, 1_770_000);

  await clock.advance(100_000);
  assert.equal(poller.onClientConnect(), true);
  await flush();
  assert.equal(refreshes(), 2);
});

test('handles in-flight disconnect, queued triggerRefresh, and stop() draining cleanly', async t => {
  let calls = 0;
  const resolvers = [];
  const { clock, poller } = setup(t, {
    refresh: () => (++calls, new Promise(r => resolvers.push(() => r(true))))
  });

  assert.equal(poller.onClientConnect(), true);
  assert.equal(poller.onClientConnect(), false); // deduplicated while in flight
  assert.equal(calls, 1);

  // Explicit triggerRefresh() during an active refresh queues one follow-up pass
  const p1 = poller.triggerRefresh();
  const p2 = poller.triggerRefresh();
  poller.onClientDisconnect();
  poller.onClientDisconnect();

  resolvers.shift()();
  await flush();
  assert.equal(calls, 2);

  // stop() waits for the active refresh and schedules no new timer
  const stopDone = poller.stop();
  resolvers.shift()();
  await Promise.all([p1, p2, stopDone]);
  assert.equal(poller.mode(), 'paused');
  assert.equal(clock.pending().length, 0);
  assert.equal(await poller.triggerRefresh(), false);
});

test('handles skipped refresh (false), thrown errors, STALE_AFTER_MS=0, and >32-bit delays', async t => {
  let nextResult = false;
  let calls = 0;
  const skipped = setup(t, {
    refresh: async () => (++calls, nextResult === 'throw' ? Promise.reject(new Error('boom')) : nextResult)
  });
  assert.equal(skipped.poller.onClientConnect(), true);
  await flush();
  assert.equal(calls, 1);
  // Returning false leaves cache stale, so next connect tries again
  skipped.poller.onClientDisconnect();
  nextResult = 'throw';
  assert.equal(skipped.poller.onClientConnect(), true);
  await flush();
  assert.equal(calls, 2);
  assert.equal(skipped.poller.isRefreshing(), false);
  // Failed attempt backs off instead of hammering on immediate reconnect
  skipped.poller.onClientDisconnect();
  assert.equal(skipped.poller.onClientConnect(), false);

  const alwaysStale = setup(t, { staleAfterMs: 0 });
  assert.equal(alwaysStale.poller.onClientConnect(), true);
  await flush();
  assert.equal(alwaysStale.poller.onClientConnect(), true);
  await flush();
  assert.equal(alwaysStale.refreshes(), 2);

  const longIdle = setup(t, { idlePollIntervalMs: 2_500_000_000 });
  assert.equal(longIdle.clock.pending()[0].delay, 2_147_483_647);
  await longIdle.clock.advance(2_147_483_647);
  assert.equal(longIdle.refreshes(), 0);
  assert.equal(longIdle.clock.pending()[0].delay, 352_516_353);
  await longIdle.clock.advance(352_516_353);
  assert.equal(longIdle.refreshes(), 1);
});

test('respects { ok, retryAfterMs } rate-limit backoff and clears it once passed or on manual refresh success', async t => {
  let calls = 0;
  let nextReturn = { ok: true, retryAfterMs: 300_000 };
  const { clock, poller } = setup(t, {
    pollIntervalMs: 60_000,
    staleAfterMs: 60_000,
    refresh: async () => (++calls, nextReturn)
  });

  // Initial connect triggers refresh #1 which signals 5-minute backoff
  assert.equal(poller.onClientConnect(), true);
  await flush();
  assert.equal(calls, 1);
  assert.equal(clock.pending()[0].delay, 300_000);

  // Even after pollIntervalMs / staleAfterMs, automatic polling and reconnects respect backoff
  await clock.advance(120_000);
  assert.equal(calls, 1);
  poller.onClientDisconnect();
  assert.equal(poller.onClientConnect(), false);
  assert.equal(clock.pending()[0].delay, 180_000);

  // Once backoff expires, automatic poll runs and returns to normal pollIntervalMs
  nextReturn = true;
  await clock.advance(179_999);
  assert.equal(calls, 1);
  await clock.advance(1);
  assert.equal(calls, 2);
  assert.equal(clock.pending()[0].delay, 60_000);

  // Set backoff again, then verify manual triggerRefresh() success without backoff clears it
  nextReturn = { ok: true, retryAfterMs: 240_000 };
  await clock.advance(60_000);
  assert.equal(calls, 3);
  assert.equal(clock.pending()[0].delay, 240_000);

  nextReturn = { ok: true };
  await clock.advance(10_000);
  assert.equal(await poller.triggerRefresh(), true);
  assert.equal(calls, 4);
  assert.equal(clock.pending()[0].delay, 60_000);
});
