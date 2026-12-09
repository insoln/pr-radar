import test from 'node:test';
import assert from 'node:assert/strict';
import { createPoller, parsePollConfig } from '../src/poller.js';

function createFakeClock(start = 1_700_000_000_000) {
  let time = start;
  let nextId = 1;
  const timers = new Map();

  return {
    now: () => time,
    schedule(fn, delay) {
      const id = nextId++;
      timers.set(id, { id, fn, runAt: time + delay, delay });
      return id;
    },
    cancel(id) {
      timers.delete(id);
    },
    pending() {
      return [...timers.values()].sort((a, b) => a.runAt - b.runAt);
    },
    async advance(ms) {
      const target = time + ms;
      while (true) {
        const next = [...timers.values()]
          .filter(t => t.runAt <= target)
          .sort((a, b) => a.runAt - b.runAt)[0];
        if (!next) break;
        timers.delete(next.id);
        time = next.runAt;
        next.fn();
        await Promise.resolve();
        await Promise.resolve();
      }
      time = target;
    },
    setTime(ms) {
      time = ms;
    }
  };
}

test('parsePollConfig uses backward-compatible defaults', () => {
  assert.deepEqual(parsePollConfig({}), {
    pollIntervalMs: 60_000,
    idlePollIntervalMs: 0,
    staleAfterMs: 60_000
  });
});

test('parsePollConfig derives STALE_AFTER_MS from POLL_INTERVAL_MS and accepts zero values', () => {
  assert.deepEqual(
    parsePollConfig({ POLL_INTERVAL_MS: '120000' }),
    { pollIntervalMs: 120_000, idlePollIntervalMs: 0, staleAfterMs: 120_000 }
  );
  assert.deepEqual(
    parsePollConfig({ POLL_INTERVAL_MS: '60000', IDLE_POLL_INTERVAL_MS: '1800000', STALE_AFTER_MS: '0' }),
    { pollIntervalMs: 60_000, idlePollIntervalMs: 1_800_000, staleAfterMs: 0 }
  );
  assert.deepEqual(
    parsePollConfig({ POLL_INTERVAL_MS: '0', IDLE_POLL_INTERVAL_MS: '-5', STALE_AFTER_MS: 'abc' }),
    { pollIntervalMs: 60_000, idlePollIntervalMs: 0, staleAfterMs: 60_000 }
  );
});

test('pauses polling completely when idle with default IDLE_POLL_INTERVAL_MS=0', async () => {
  const clock = createFakeClock();
  let refreshes = 0;
  const poller = createPoller({
    pollIntervalMs: 60_000,
    idlePollIntervalMs: 0,
    staleAfterMs: 60_000,
    refresh: async () => { refreshes += 1; return true; },
    now: clock.now,
    schedule: clock.schedule,
    cancel: clock.cancel
  });

  poller.start();
  assert.equal(poller.mode(), 'paused');
  assert.equal(clock.pending().length, 0);

  await clock.advance(3_600_000);
  assert.equal(refreshes, 0);
  poller.stop();
});

test('refreshes on connect when stale, polls actively while connected, and pauses when last client disconnects', async () => {
  const clock = createFakeClock();
  let refreshes = 0;
  const poller = createPoller({
    pollIntervalMs: 60_000,
    idlePollIntervalMs: 0,
    staleAfterMs: 60_000,
    refresh: async () => { refreshes += 1; return true; },
    now: clock.now,
    schedule: clock.schedule,
    cancel: clock.cancel
  });

  poller.start();
  assert.equal(poller.onClientConnect(), true);
  assert.equal(poller.mode(), 'active');
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(refreshes, 1);

  // Active polling continues while client is connected
  await clock.advance(60_000);
  assert.equal(refreshes, 2);

  // Second client connects while data is fresh -> no immediate refresh
  await clock.advance(20_000);
  assert.equal(poller.onClientConnect(), false);
  assert.equal(refreshes, 2);

  // First client disconnects -> still 1 client, keeps polling
  poller.onClientDisconnect();
  assert.equal(poller.mode(), 'active');
  await clock.advance(40_000);
  assert.equal(refreshes, 3);

  // Last client disconnects -> timer cancelled, paused
  poller.onClientDisconnect();
  assert.equal(poller.mode(), 'paused');
  assert.equal(clock.pending().length, 0);
  await clock.advance(600_000);
  assert.equal(refreshes, 3);

  // Reconnecting after idle period (> STALE_AFTER_MS) triggers immediate refresh
  assert.equal(poller.onClientConnect(), true);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(refreshes, 4);
  poller.stop();
});

test('does not refresh immediately on reconnect when cached data is still fresh', async () => {
  const clock = createFakeClock();
  let refreshes = 0;
  const poller = createPoller({
    pollIntervalMs: 60_000,
    idlePollIntervalMs: 0,
    staleAfterMs: 60_000,
    initialLastRefreshAt: clock.now() - 15_000,
    refresh: async () => { refreshes += 1; return true; },
    now: clock.now,
    schedule: clock.schedule,
    cancel: clock.cancel
  });

  poller.start();
  assert.equal(poller.onClientConnect(), false);
  assert.equal(refreshes, 0);
  // Next active tick fires at the remaining 45s
  assert.equal(clock.pending().length, 1);
  assert.equal(clock.pending()[0].delay, 45_000);

  await clock.advance(44_999);
  assert.equal(refreshes, 0);
  await clock.advance(1);
  assert.equal(refreshes, 1);
  poller.stop();
});

test('uses IDLE_POLL_INTERVAL_MS when configured and switches smoothly between idle and active', async () => {
  const clock = createFakeClock();
  let refreshes = 0;
  const poller = createPoller({
    pollIntervalMs: 60_000,
    idlePollIntervalMs: 1_800_000,
    staleAfterMs: 60_000,
    refresh: async () => { refreshes += 1; return true; },
    now: clock.now,
    schedule: clock.schedule,
    cancel: clock.cancel
  });

  poller.start();
  assert.equal(poller.mode(), 'idle');
  assert.equal(clock.pending()[0].delay, 1_800_000);

  await clock.advance(1_799_999);
  assert.equal(refreshes, 0);
  await clock.advance(1);
  assert.equal(refreshes, 1);
  assert.equal(clock.pending()[0].delay, 1_800_000);

  // Client connects 10s after idle refresh -> fresh, no immediate refresh, active tick in 50s
  await clock.advance(10_000);
  assert.equal(poller.onClientConnect(), false);
  assert.equal(poller.mode(), 'active');
  assert.equal(refreshes, 1);
  assert.equal(clock.pending()[0].delay, 50_000);

  // Client disconnects 20s later -> back to idle for remaining 1_770_000ms
  await clock.advance(20_000);
  poller.onClientDisconnect();
  assert.equal(poller.mode(), 'idle');
  assert.equal(clock.pending()[0].delay, 1_770_000);

  // Client reconnects 100s later (total 130s since last refresh >= 60s stale) -> immediate refresh
  await clock.advance(100_000);
  assert.equal(poller.onClientConnect(), true);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(refreshes, 2);
  poller.stop();
});

test('does not schedule active polling if last client disconnects while refresh is in flight', async () => {
  const clock = createFakeClock();
  let resolveRefresh;
  let refreshes = 0;
  const poller = createPoller({
    pollIntervalMs: 60_000,
    idlePollIntervalMs: 0,
    staleAfterMs: 60_000,
    refresh: () => {
      refreshes += 1;
      return new Promise(resolve => { resolveRefresh = () => resolve(true); });
    },
    now: clock.now,
    schedule: clock.schedule,
    cancel: clock.cancel
  });

  poller.start();
  assert.equal(poller.onClientConnect(), true);
  assert.equal(poller.isRefreshing(), true);

  // Second client connecting while refresh is in flight does not start a duplicate refresh
  assert.equal(poller.onClientConnect(), false);
  assert.equal(refreshes, 1);

  // Both clients disconnect before refresh completes
  poller.onClientDisconnect();
  poller.onClientDisconnect();
  assert.equal(poller.mode(), 'paused');

  resolveRefresh();
  await Promise.resolve();
  await Promise.resolve();

  assert.equal(poller.isRefreshing(), false);
  assert.equal(clock.pending().length, 0);
  poller.stop();
});

test('does not treat STALE_AFTER_MS > POLL_INTERVAL_MS as immediately stale on connect', async () => {
  const clock = createFakeClock();
  let refreshes = 0;
  const poller = createPoller({
    pollIntervalMs: 60_000,
    idlePollIntervalMs: 0,
    staleAfterMs: 120_000,
    initialLastRefreshAt: clock.now() - 80_000,
    refresh: async () => { refreshes += 1; return true; },
    now: clock.now,
    schedule: clock.schedule,
    cancel: clock.cancel
  });

  poller.start();
  assert.equal(poller.onClientConnect(), false);
  assert.equal(refreshes, 0);
  assert.equal(clock.pending()[0].delay, 40_000);
  poller.stop();
});
