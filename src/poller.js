const DEFAULT_POLL_INTERVAL_MS = 60_000;
const DEFAULT_IDLE_POLL_INTERVAL_MS = 0;

function parseMs(value, fallback, { allowZero }) {
  if (value === undefined || value === null) return fallback;
  const trimmed = String(value).trim();
  if (!trimmed) return fallback;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return fallback;
  if (allowZero ? parsed < 0 : parsed <= 0) return fallback;
  return parsed;
}

function normalizeTimestamp(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : null;
}

export function parsePollConfig(env = process.env) {
  const pollIntervalMs = parseMs(env.POLL_INTERVAL_MS, DEFAULT_POLL_INTERVAL_MS, { allowZero: false });
  const idlePollIntervalMs = parseMs(env.IDLE_POLL_INTERVAL_MS, DEFAULT_IDLE_POLL_INTERVAL_MS, { allowZero: true });
  const staleAfterMs = parseMs(env.STALE_AFTER_MS, pollIntervalMs, { allowZero: true });
  return { pollIntervalMs, idlePollIntervalMs, staleAfterMs };
}

export function createPoller({
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  idlePollIntervalMs = DEFAULT_IDLE_POLL_INTERVAL_MS,
  staleAfterMs = pollIntervalMs,
  refresh,
  initialLastRefreshAt = null,
  now = () => Date.now(),
  schedule = setTimeout,
  cancel = clearTimeout
}) {
  let started = false;
  let clients = 0;
  let lastAttemptAt = normalizeTimestamp(initialLastRefreshAt);
  let timer = null;
  let refreshPromise = null;

  function clearTimer() {
    if (timer !== null) {
      cancel(timer);
      timer = null;
    }
  }

  function mode() {
    if (clients > 0) return 'active';
    return idlePollIntervalMs > 0 ? 'idle' : 'paused';
  }

  function isStale() {
    if (lastAttemptAt === null) return true;
    return Math.max(0, now() - lastAttemptAt) >= staleAfterMs;
  }

  function nextDelay() {
    if (clients > 0) {
      if (lastAttemptAt === null) return pollIntervalMs;
      const elapsed = Math.max(0, now() - lastAttemptAt);
      if (elapsed < pollIntervalMs) return pollIntervalMs - elapsed;
      if (elapsed < staleAfterMs) return Math.min(pollIntervalMs, staleAfterMs - elapsed);
      return pollIntervalMs;
    }
    if (idlePollIntervalMs <= 0) return null;
    if (lastAttemptAt === null) return idlePollIntervalMs;
    const elapsed = Math.max(0, now() - lastAttemptAt);
    return elapsed < idlePollIntervalMs ? idlePollIntervalMs - elapsed : idlePollIntervalMs;
  }

  function scheduleNext() {
    clearTimer();
    if (!started || refreshPromise) return;
    const delay = nextDelay();
    if (delay === null) return;
    timer = schedule(() => {
      timer = null;
      runRefresh().catch(() => {});
    }, delay);
  }

  function runRefresh() {
    if (refreshPromise) return refreshPromise;
    clearTimer();
    refreshPromise = (async () => {
      let skipped = false;
      try {
        const result = await refresh();
        skipped = result === false;
        return !skipped;
      } finally {
        if (!skipped) lastAttemptAt = now();
        refreshPromise = null;
        scheduleNext();
      }
    })();
    return refreshPromise;
  }

  return {
    start() {
      if (started) return;
      started = true;
      if (clients > 0 && isStale()) {
        runRefresh().catch(() => {});
      } else {
        scheduleNext();
      }
    },
    stop() {
      started = false;
      clearTimer();
    },
    onClientConnect() {
      const wasIdle = clients === 0;
      clients += 1;
      if (!started) return false;
      if (isStale()) {
        if (!refreshPromise) {
          runRefresh().catch(() => {});
          return true;
        }
        return false;
      }
      if (wasIdle) scheduleNext();
      return false;
    },
    onClientDisconnect() {
      if (clients === 0) return;
      clients -= 1;
      if (!started) return;
      if (clients === 0) scheduleNext();
    },
    triggerRefresh() {
      return runRefresh();
    },
    isStale,
    mode,
    clientCount: () => clients,
    lastAttemptAt: () => lastAttemptAt,
    isRefreshing: () => Boolean(refreshPromise)
  };
}
