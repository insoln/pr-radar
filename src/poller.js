const MAX_DELAY = 2_147_483_647;

function parseMs(value, fallback, allowZero = false) {
  const text = String(value ?? '').trim();
  const num = text ? Number(text) : NaN;
  return Number.isFinite(num) && (allowZero ? num >= 0 : num > 0) ? num : fallback;
}

function toMs(value) {
  if (value == null) return null;
  const num = typeof value === 'number' ? value : Date.parse(String(value));
  return Number.isFinite(num) ? num : null;
}

export function parsePollConfig(env = process.env, overrides = {}) {
  const pollIntervalMs = overrides.pollIntervalMs ?? parseMs(env.POLL_INTERVAL_MS, 60_000);
  return {
    pollIntervalMs,
    idlePollIntervalMs: overrides.idlePollIntervalMs ?? parseMs(env.IDLE_POLL_INTERVAL_MS, 0, true),
    staleAfterMs: overrides.staleAfterMs ?? parseMs(env.STALE_AFTER_MS, pollIntervalMs, true)
  };
}

export function createPoller({
  pollIntervalMs = 60_000,
  idlePollIntervalMs = 0,
  staleAfterMs = pollIntervalMs,
  refresh,
  initialLastRefreshAt = null,
  now = Date.now,
  schedule = setTimeout,
  cancel = clearTimeout
}) {
  let started = false;
  let stopped = false;
  let rerunQueued = false;
  let clients = 0;
  let lastAttemptAt = toMs(initialLastRefreshAt);
  let retryAfterUntil = null;
  let timer = null;
  let refreshPromise = null;

  const clearTimer = () => { if (timer !== null) { cancel(timer); timer = null; } };
  const isStale = () => lastAttemptAt === null || Math.max(0, now() - lastAttemptAt) >= staleAfterMs;
  const mode = () => (!started ? 'paused' : clients > 0 ? 'active' : idlePollIntervalMs > 0 ? 'idle' : 'paused');
  const kick = () => { runRefresh().catch(() => {}); };

  function backoffRemaining() {
    if (retryAfterUntil === null) return 0;
    const remaining = retryAfterUntil - now();
    if (remaining <= 0) {
      retryAfterUntil = null;
      return 0;
    }
    return remaining;
  }

  function nextDelay() {
    const interval = clients > 0 ? pollIntervalMs : idlePollIntervalMs;
    if (interval <= 0) return null;
    const backoff = backoffRemaining();
    let delay;
    if (lastAttemptAt === null) {
      delay = interval;
    } else {
      const elapsed = Math.max(0, now() - lastAttemptAt);
      if (elapsed < interval) delay = interval - elapsed;
      else if (clients > 0 && elapsed < staleAfterMs) delay = Math.min(interval, staleAfterMs - elapsed);
      else delay = backoff > 0 ? backoff : interval;
    }
    return Math.max(delay, backoff);
  }

  function scheduleDelay(delay) {
    clearTimer();
    if (!started || refreshPromise || delay === null) return;
    timer = delay > MAX_DELAY
      ? schedule(() => { timer = null; scheduleDelay(delay - MAX_DELAY); }, MAX_DELAY)
      : schedule(() => { timer = null; kick(); }, delay);
  }
  const scheduleNext = () => scheduleDelay(nextDelay());

  function runRefresh() {
    if (stopped) return Promise.resolve(false);
    if (refreshPromise) return refreshPromise;
    clearTimer();
    return (refreshPromise = (async () => {
      let ok = true;
      let threw = false;
      let retryAfterMs = null;
      try {
        const result = await refresh();
        if (result && typeof result === 'object') {
          ok = result.ok !== false;
          if (typeof result.retryAfterMs === 'number' && Number.isFinite(result.retryAfterMs) && result.retryAfterMs > 0) {
            retryAfterMs = result.retryAfterMs;
          }
        } else {
          ok = result !== false;
        }
        return ok;
      } catch (error) {
        threw = true;
        throw error;
      } finally {
        const current = now();
        if (ok) lastAttemptAt = current;
        if (retryAfterMs !== null) retryAfterUntil = current + retryAfterMs;
        else if (ok && !threw) retryAfterUntil = null;
        refreshPromise = null;
        if (rerunQueued && !stopped) { rerunQueued = false; kick(); }
        else scheduleNext();
      }
    })());
  }

  return {
    start() {
      if (started) return;
      started = true;
      stopped = false;
      if (clients > 0 && isStale() && backoffRemaining() === 0) kick(); else scheduleNext();
    },
    async stop() {
      started = false;
      stopped = true;
      rerunQueued = false;
      clearTimer();
      await refreshPromise?.catch(() => {});
    },
    onClientConnect() {
      const wasIdle = clients++ === 0;
      if (!started) return false;
      if (isStale() && backoffRemaining() === 0) return refreshPromise ? false : (kick(), true);
      if (wasIdle) scheduleNext();
      return false;
    },
    onClientDisconnect() {
      if (clients > 0 && --clients === 0 && started) scheduleNext();
    },
    triggerRefresh() {
      if (stopped) return Promise.resolve(false);
      if (!refreshPromise) return runRefresh();
      rerunQueued = true;
      return refreshPromise.catch(() => false).then(() => (refreshPromise || (stopped ? false : runRefresh())));
    },
    mode,
    clientCount: () => clients,
    isRefreshing: () => Boolean(refreshPromise)
  };
}
