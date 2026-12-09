const $ = selector => document.querySelector(selector);

const COLLAPSED_KEY = 'pr-radar.collapsedRepos';
const HIDDEN_PAUSE_MS = 2 * 60 * 1000;
const RELATIVE_TICK_MS = 30_000;
const DEFAULT_REVIEW = { level: 'muted', label: 'NO REVIEW', title: 'No review required' };
const PRIORITY_ORDER = { error: 0, attention: 1, stale: 2, ready: 3, waiting: 4, muted: 5 };

let state = null;
let clientError = null;
let refreshBusy = false;
let tokenBusy = false;
let tokenMessage = null;
let lastWatchedKey = null;

let eventSource = null;
let hideTimer = null;
let pausedByVisibility = false;
let fallbackFetched = false;

const filters = {
  scope: 'all',
  hideDrafts: false,
  hideEmpty: false,
  query: '',
  sort: 'priority'
};

const collapsedRepos = loadCollapsedRepos();

function loadCollapsedRepos() {
  try {
    const raw = localStorage.getItem(COLLAPSED_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(parsed) ? parsed.filter(v => typeof v === 'string') : []);
  } catch {
    return new Set();
  }
}

function saveCollapsedRepos() {
  try {
    localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...collapsedRepos]));
  } catch {
    // Ignore storage errors (e.g. private mode / quota)
  }
}

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, ch => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[ch]));
}

function plural(count, one, many = `${one}s`) {
  return `${count} ${count === 1 ? one : many}`;
}

function timestamp(iso) {
  if (!iso) return NaN;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : NaN;
}

function age(iso) {
  const ms = timestamp(iso);
  if (!Number.isFinite(ms)) return '—';
  const seconds = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86400)}d`;
}

function badgeClass(value) {
  return String(value || 'UNKNOWN').toLowerCase().replaceAll('_', '-');
}

function safeHref(url) {
  try {
    const parsed = new URL(String(url || ''));
    return parsed.protocol === 'https:' ? parsed.href : null;
  } catch {
    return null;
  }
}

function getReview(pr) {
  return pr.review || DEFAULT_REVIEW;
}

function countLevels(prs) {
  const counts = {};
  for (const pr of prs) {
    const level = pr.status?.level || 'muted';
    counts[level] = (counts[level] || 0) + 1;
  }
  return counts;
}

function formatRepoCounts(visible, total, isFiltered) {
  const counts = countLevels(visible);
  const parts = [
    isFiltered && visible.length !== total
      ? `${visible.length}/${plural(total, 'PR')}`
      : plural(total, 'PR')
  ];
  if (counts.error) parts.push(`${counts.error} error`);
  if (counts.attention) parts.push(`${counts.attention} attention`);
  if (counts.stale) parts.push(`${counts.stale} stale`);
  if (counts.waiting) parts.push(`${counts.waiting} waiting`);
  if (counts.ready) parts.push(`${counts.ready} ready`);
  if (counts.muted) parts.push(`${counts.muted} draft`);
  return parts.join(' · ');
}

function matchesFilter(repo, pr) {
  if (filters.hideDrafts && pr.isDraft) return false;

  if (filters.scope === 'error' && pr.status?.level !== 'error') return false;
  if (filters.scope === 'attention') {
    const isYourReview = pr.status?.level === 'attention' || getReview(pr).level === 'attention';
    if (!isYourReview) return false;
  }
  if (filters.scope === 'mine') {
    const viewer = state?.viewerLogin?.toLowerCase();
    const author = pr.author?.login?.toLowerCase();
    if (!viewer || author !== viewer) return false;
  }

  const q = filters.query.trim().toLowerCase();
  if (!q) return true;

  const haystack = [
    repo,
    pr.title,
    `#${pr.number}`,
    pr.author?.login ? `@${pr.author.login}` : 'ghost',
    pr.baseRefName
  ].join(' ').toLowerCase();

  return haystack.includes(q);
}

function sortPrs(list) {
  const sorted = [...list];
  sorted.sort((a, b) => {
    if (filters.sort === 'number') return (b.number || 0) - (a.number || 0);
    if (filters.sort === 'priority') {
      const rankA = PRIORITY_ORDER[a.status?.level] ?? 99;
      const rankB = PRIORITY_ORDER[b.status?.level] ?? 99;
      if (rankA !== rankB) return rankA - rankB;
    }
    const timeA = timestamp(a.updatedAt);
    const timeB = timestamp(b.updatedAt);
    const diff = (Number.isFinite(timeB) ? timeB : -Infinity) - (Number.isFinite(timeA) ? timeA : -Infinity);
    if (diff !== 0) return diff;
    return (b.number || 0) - (a.number || 0);
  });
  return sorted;
}

function hasActivePrFilter() {
  return filters.scope !== 'all' || filters.hideDrafts || filters.query.trim().length > 0;
}

function renderPrRow(pr) {
  const review = getReview(pr);
  const href = safeHref(pr.url);
  const reasons = Array.isArray(pr.status?.reasons) ? pr.status.reasons.join(' · ') : '';
  const threads = pr.unresolvedThreads > 0
    ? `<span class="threads" title="${plural(pr.unresolvedThreads, 'unresolved thread')}">💬 ${pr.unresolvedThreads}</span>`
    : '';

  const content = `
    <span class="title-cell">
      <span class="title">#${esc(pr.number)} ${esc(pr.title)}</span>
      ${threads}
    </span>
    <span class="author">@${esc(pr.author?.login || 'ghost')}</span>
    <span class="badge target optional" title="Target branch">${esc(pr.baseRefName || '?')}</span>
    <span class="badge ci-${badgeClass(pr.ciState)} optional">CI ${esc(pr.ciState || 'UNKNOWN')}</span>
    <span class="badge pr-${badgeClass(pr.mergeStateStatus)} optional">${esc(pr.mergeStateStatus || 'UNKNOWN')}</span>
    <span class="badge review-${badgeClass(review.level)} optional" title="${esc(review.title)}">${esc(review.label)}</span>
    <span class="status ${badgeClass(pr.status?.level || 'muted')}">${esc(pr.status?.label || 'Unknown')}</span>
    <span class="age" data-time="${esc(pr.updatedAt || '')}">${age(pr.updatedAt)}</span>
  `;

  if (href) {
    return `<a class="pr" href="${esc(href)}" target="_blank" rel="noopener noreferrer" title="${esc(reasons)}">${content}</a>`;
  }
  return `<div class="pr" title="${esc(reasons)}">${content}</div>`;
}

function renderTree() {
  if (!state) return;

  const entries = Object.entries(state.repos || {});
  const hasRepos = entries.length > 0;
  $('#toolbar').hidden = !hasRepos;
  $('#empty').hidden = hasRepos;

  if (!hasRepos) {
    $('#tree').innerHTML = '';
    $('#noMatches').hidden = true;
    return;
  }

  const prFiltered = hasActivePrFilter();
  const blocks = [];
  let totalVisible = 0;

  for (const [repo, list] of entries) {
    const visible = sortPrs(list.filter(pr => matchesFilter(repo, pr)));
    const repoError = state.repoErrors?.[repo];
    if (filters.hideEmpty && visible.length === 0 && !repoError) continue;
    totalVisible += visible.length;

    const collapsed = collapsedRepos.has(repo);
    const countsText = formatRepoCounts(visible, list.length, prFiltered);
    const errorHtml = repoError
      ? `<div class="repo-error" role="alert">${esc(repoError)}</div>`
      : '';
    const rowsHtml = visible.length
      ? `<div class="repo-list"${collapsed ? ' hidden' : ''}>${visible.map(renderPrRow).join('')}</div>`
      : '';

    blocks.push(`
      <article class="repo">
        <button type="button" class="repo-head" data-toggle-repo="${esc(repo)}" aria-expanded="${!collapsed}">
          <span class="repo-name"><span class="chevron" aria-hidden="true">${collapsed ? '▶' : '▼'}</span> ${esc(repo)}</span>
          <span class="counts">${esc(countsText)}</span>
        </button>
        ${errorHtml}
        ${rowsHtml}
      </article>
    `);
  }

  $('#tree').innerHTML = blocks.join('');
  $('#noMatches').hidden = blocks.length > 0 && (!prFiltered || totalVisible > 0);
}

function renderError() {
  const message = state?.lastError || clientError || '';
  const el = $('#error');
  el.hidden = !message;
  el.textContent = message;
}

function syncRefreshButton() {
  const btn = $('#refresh');
  const busy = refreshBusy || Boolean(state?.refreshing);
  btn.disabled = busy;
  btn.textContent = busy ? '↻ Refreshing…' : '↻ Refresh';
}

function setStatusNote(el, text, isError = false) {
  el.textContent = text;
  el.classList.toggle('is-error', isError);
}

function renderTokenSection() {
  if (!state) return;
  const input = $('#token');
  const submit = $('#tokenSubmit');
  const status = $('#tokenStatus');

  if (state.tokenManaged) {
    input.disabled = true;
    submit.disabled = true;
    const identity = state.viewerLogin ? ` · Connected as @${state.viewerLogin}` : '';
    setStatusNote(status, `Token is managed by the deployment${identity}`);
    return;
  }

  input.disabled = tokenBusy;
  submit.disabled = tokenBusy;

  if (tokenMessage) {
    setStatusNote(status, tokenMessage.text, tokenMessage.isError);
  } else if (state.configured && state.viewerLogin) {
    setStatusNote(status, `Connected as @${state.viewerLogin}`);
  } else if (state.configured) {
    setStatusNote(status, 'Token configured');
  } else {
    setStatusNote(status, 'No token configured');
  }
}

function watchedRepoSet() {
  return new Set(Object.keys(state?.repos || {}).map(repo => repo.toLowerCase()));
}

function syncSearchResultButtons() {
  const watched = watchedRepoSet();
  document.querySelectorAll('#results [data-add]').forEach(btn => {
    const repo = btn.dataset.add || '';
    const isAdded = watched.has(repo.toLowerCase());
    if (isAdded) {
      btn.textContent = 'Added';
      btn.disabled = true;
    } else if (btn.textContent === 'Added') {
      btn.textContent = 'Add';
      btn.disabled = false;
    }
  });
}

function renderWatched() {
  if (!state) return;
  const repos = Object.keys(state.repos || {});
  const key = repos.join('\n');
  if (key === lastWatchedKey) {
    syncSearchResultButtons();
    return;
  }
  lastWatchedKey = key;

  $('#watched').innerHTML = repos.length
    ? `<h4>Watched</h4>${repos.map(repo => `
        <div class="repo-option">
          <span>${esc(repo)}</span>
          <button type="button" data-remove="${esc(repo)}">Remove</button>
        </div>
      `).join('')}`
    : '';

  syncSearchResultButtons();
}

function updateRelativeTimes() {
  document.querySelectorAll('[data-time]').forEach(el => {
    const iso = el.dataset.time;
    if (!iso) return;
    const formatted = age(iso);
    if (el.dataset.timeKind === 'updated') {
      el.textContent = formatted === '—' ? 'Not updated' : `Updated ${formatted} ago`;
    } else {
      el.textContent = formatted;
    }
  });
}

function render(next) {
  state = next;
  clientError = null;

  const entries = Object.entries(state.repos || {});
  const prs = entries.flatMap(([, list]) => list);
  const counts = countLevels(prs);
  const ci = prs.reduce(
    (acc, pr) => ({
      queued: acc.queued + (pr.checks?.queued || 0),
      running: acc.running + (pr.checks?.running || 0)
    }),
    { queued: 0, running: 0 }
  );

  const summaryParts = [plural(entries.length, 'repo'), plural(prs.length, 'open PR')];
  if (counts.error) summaryParts.push(`${counts.error} ${counts.error === 1 ? 'needs' : 'need'} action`);
  if (counts.attention) summaryParts.push(`${counts.attention} your review`);
  if (counts.stale) summaryParts.push(`${counts.stale} stale`);
  if (counts.ready) summaryParts.push(`${counts.ready} ready`);
  if (counts.waiting) summaryParts.push(`${counts.waiting} waiting`);
  if (counts.muted) summaryParts.push(`${counts.muted} draft`);
  if (ci.queued) summaryParts.push(`${ci.queued} CI queued`);
  if (ci.running) summaryParts.push(`${ci.running} CI running`);
  $('#summary').textContent = summaryParts.join(' · ');

  const freshness = $('#freshness');
  if (state.lastUpdate) {
    freshness.dataset.time = state.lastUpdate;
    const formatted = age(state.lastUpdate);
    freshness.textContent = formatted === '—' ? 'Not updated' : `Updated ${formatted} ago`;
  } else {
    delete freshness.dataset.time;
    freshness.textContent = 'Not updated';
  }

  $('#quota').textContent = state.rateLimit
    ? `API ${state.rateLimit.remaining}/${state.rateLimit.limit}`
    : '';

  renderError();
  syncRefreshButton();
  renderTree();
  renderTokenSection();
  renderWatched();
}

function syncToolbarUI() {
  document.querySelectorAll('.chip[data-filter]').forEach(btn => {
    btn.setAttribute('aria-pressed', String(btn.dataset.filter === filters.scope));
  });
  document.querySelectorAll('.chip[data-toggle]').forEach(btn => {
    btn.setAttribute('aria-pressed', String(Boolean(filters[btn.dataset.toggle])));
  });
  $('#filterSearch').value = filters.query;
  $('#sortSelect').value = filters.sort;
}

function resetFilters() {
  filters.scope = 'all';
  filters.hideDrafts = false;
  filters.hideEmpty = false;
  filters.query = '';
  syncToolbarUI();
  renderTree();
}

async function json(url, options) {
  const response = await fetch(url, {
    headers: { 'Content-Type': 'application/json' },
    ...options
  });
  const body = response.status === 204 ? null : await response.json().catch(() => null);
  if (!response.ok) throw new Error(body?.error || `HTTP ${response.status}`);
  return body;
}

function setConnectionStatus(message) {
  const el = $('#connection');
  el.hidden = !message;
  el.textContent = message || '';
}

function closeEvents() {
  if (eventSource) {
    eventSource.close();
    eventSource = null;
  }
}

function connectEvents() {
  closeEvents();
  const source = new EventSource('/api/events');
  eventSource = source;

  source.onopen = () => {
    setConnectionStatus('');
  };

  source.onmessage = event => {
    try {
      setConnectionStatus('');
      render(JSON.parse(event.data));
    } catch {
      // Ignore malformed event payload
    }
  };

  source.onerror = () => {
    if (pausedByVisibility) return;
    setConnectionStatus('Connection lost — reconnecting…');
    if (!state && !fallbackFetched) {
      fallbackFetched = true;
      json('/api/state').then(render).catch(() => {});
    }
  };
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') {
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      pausedByVisibility = true;
      closeEvents();
    }, HIDDEN_PAUSE_MS);
  } else {
    clearTimeout(hideTimer);
    hideTimer = null;
    updateRelativeTimes();
    if (pausedByVisibility || !eventSource) {
      pausedByVisibility = false;
      setConnectionStatus('Reconnecting…');
      connectEvents();
    }
  }
});

// Toolbar interactions
$('#toolbar').addEventListener('click', event => {
  const filterBtn = event.target.closest('.chip[data-filter]');
  if (filterBtn) {
    filters.scope = filterBtn.dataset.filter;
    syncToolbarUI();
    renderTree();
    return;
  }

  const toggleBtn = event.target.closest('.chip[data-toggle]');
  if (toggleBtn) {
    const key = toggleBtn.dataset.toggle;
    filters[key] = !filters[key];
    syncToolbarUI();
    renderTree();
  }
});

$('#filterSearch').addEventListener('input', event => {
  filters.query = event.target.value;
  renderTree();
});

$('#filterSearch').addEventListener('keydown', event => {
  if (event.key !== 'Escape') return;
  if (filters.query) {
    event.preventDefault();
    filters.query = '';
    $('#filterSearch').value = '';
    renderTree();
  } else {
    $('#filterSearch').blur();
  }
});

$('#sortSelect').addEventListener('change', event => {
  filters.sort = event.target.value;
  renderTree();
});

$('#resetFilters').addEventListener('click', resetFilters);

document.addEventListener('keydown', event => {
  if (event.key !== '/' || event.ctrlKey || event.metaKey || event.altKey) return;
  if ($('#settingsDialog').open) return;
  const tag = document.activeElement?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || document.activeElement?.isContentEditable) return;
  if ($('#toolbar').hidden) return;

  event.preventDefault();
  $('#filterSearch').focus();
  $('#filterSearch').select();
});

// Collapsible repository headers
$('#tree').addEventListener('click', event => {
  const btn = event.target.closest('[data-toggle-repo]');
  if (!btn) return;
  const repo = btn.dataset.toggleRepo;
  if (collapsedRepos.has(repo)) collapsedRepos.delete(repo);
  else collapsedRepos.add(repo);
  saveCollapsedRepos();
  renderTree();
});

// Header & empty-state actions
function openSettings() {
  tokenMessage = null;
  setStatusNote($('#addRepoStatus'), '');
  renderTokenSection();
  $('#settingsDialog').showModal();
}

$('#settings').addEventListener('click', openSettings);
document.querySelectorAll('.open-settings').forEach(btn => btn.addEventListener('click', openSettings));

$('#refresh').addEventListener('click', async () => {
  if (refreshBusy) return;
  refreshBusy = true;
  syncRefreshButton();
  try {
    await json('/api/refresh', { method: 'POST' });
    clientError = null;
    renderError();
  } catch (err) {
    clientError = err.message;
    renderError();
  } finally {
    refreshBusy = false;
    syncRefreshButton();
  }
});

// Settings dialog actions
$('#tokenForm').addEventListener('submit', async event => {
  event.preventDefault();
  if (tokenBusy || state?.tokenManaged) return;

  const input = $('#token');
  const submit = $('#tokenSubmit');
  tokenBusy = true;
  input.disabled = true;
  submit.disabled = true;
  submit.textContent = 'Saving…';

  try {
    const data = await json('/api/token', {
      method: 'POST',
      body: JSON.stringify({ token: input.value })
    });
    input.value = '';
    tokenMessage = { text: `Connected as @${data.login}`, isError: false };
  } catch (err) {
    tokenMessage = { text: err.message, isError: true };
  } finally {
    tokenBusy = false;
    submit.textContent = 'Save token';
    renderTokenSection();
  }
});

$('#addRepoForm').addEventListener('submit', async event => {
  event.preventDefault();
  const input = $('#repoInput');
  const btn = $('#addRepoBtn');
  const status = $('#addRepoStatus');
  const repository = input.value.trim();

  if (!/^[^/\s]+\/[^/\s]+$/.test(repository)) {
    setStatusNote(status, 'Use owner/repository', true);
    return;
  }

  btn.disabled = true;
  btn.textContent = 'Adding…';
  setStatusNote(status, '');

  try {
    await json('/api/repositories', {
      method: 'POST',
      body: JSON.stringify({ repository })
    });
    input.value = '';
    setStatusNote(status, `Added ${repository}`);
  } catch (err) {
    setStatusNote(status, err.message, true);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Add';
  }
});

$('#searchForm').addEventListener('submit', async event => {
  event.preventDefault();
  const btn = $('#searchBtn');
  const results = $('#results');

  btn.disabled = true;
  btn.textContent = 'Searching…';
  results.textContent = 'Searching…';

  try {
    const repos = await json(`/api/repositories/search?q=${encodeURIComponent($('#search').value)}`);
    const watched = watchedRepoSet();
    results.innerHTML = repos.length
      ? repos.map(repo => {
          const isAdded = watched.has(repo.nameWithOwner.toLowerCase());
          return `
            <div class="repo-option">
              <span>${esc(repo.nameWithOwner)}${repo.isPrivate ? ' 🔒' : ''}</span>
              <button type="button" data-add="${esc(repo.nameWithOwner)}"${isAdded ? ' disabled' : ''}>${isAdded ? 'Added' : 'Add'}</button>
            </div>
          `;
        }).join('')
      : 'No repositories found';
  } catch (err) {
    results.textContent = err.message;
  } finally {
    btn.disabled = false;
    btn.textContent = 'Search';
  }
});

$('#results').addEventListener('click', async event => {
  const btn = event.target.closest('[data-add]');
  if (!btn || btn.disabled) return;

  const repository = btn.dataset.add;
  btn.disabled = true;
  btn.textContent = 'Adding…';

  try {
    await json('/api/repositories', {
      method: 'POST',
      body: JSON.stringify({ repository })
    });
    btn.textContent = 'Added';
    setStatusNote($('#addRepoStatus'), '');
  } catch (err) {
    btn.disabled = false;
    btn.textContent = 'Add';
    setStatusNote($('#addRepoStatus'), err.message, true);
  }
});

$('#watched').addEventListener('click', async event => {
  const btn = event.target.closest('[data-remove]');
  if (!btn || btn.disabled) return;

  const [owner, name] = (btn.dataset.remove || '').split('/');
  btn.disabled = true;
  btn.textContent = 'Removing…';

  try {
    await json(`/api/repositories/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`, {
      method: 'DELETE'
    });
  } catch (err) {
    btn.disabled = false;
    btn.textContent = 'Remove';
    setStatusNote($('#addRepoStatus'), err.message, true);
  }
});

connectEvents();
setInterval(updateRelativeTimes, RELATIVE_TICK_MS);
