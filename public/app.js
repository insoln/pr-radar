const $ = sel => document.querySelector(sel);
const $$ = sel => document.querySelectorAll(sel);
const on = (target, ev, fn) => (typeof target === 'string' ? $(target) : target).addEventListener(ev, fn);

const COLLAPSED_KEY = 'pr-radar.collapsedRepos';
const HIDDEN_PAUSE_MS = 120_000, RELATIVE_TICK_MS = 30_000, REFRESH_TIMEOUT_MS = 15_000;
const RECONNECT_BASE_MS = 2_000, RECONNECT_MAX_MS = 30_000;
const DEFAULT_REVIEW = { level: 'muted', label: 'NO REVIEW', title: 'No review required' };
const PRIORITY_ORDER = { error: 0, attention: 1, stale: 2, ready: 3, waiting: 4, muted: 5 };
const SUMMARY_LABELS = [['error', n => `${n} ${n === 1 ? 'needs' : 'need'} action`], ['attention', 'your review'], ['stale', 'stale'], ['ready', 'ready'], ['waiting', 'waiting'], ['muted', 'draft']];
const REPO_LABELS = [['error', 'error'], ['attention', 'attention'], ['stale', 'stale'], ['waiting', 'waiting'], ['ready', 'ready'], ['muted', 'draft']];

let state = null, refreshBusy = false, refreshTimer = null, tokenBusy = false, tokenMessage = null, lastWatchedKey = null;
let eventSource = null, hideTimer = null, reconnectTimer = null, reconnectDelay = RECONNECT_BASE_MS, pausedByVisibility = false;
const filters = { scope: 'all', hideDrafts: false, hideEmpty: false, query: '', sort: 'priority' };

const collapsedRepos = (() => {
  try { const p = JSON.parse(localStorage.getItem(COLLAPSED_KEY) || '[]'); return new Set(Array.isArray(p) ? p.filter(v => typeof v === 'string') : []); }
  catch { return new Set(); }
})();
const saveCollapsedRepos = () => { try { localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...collapsedRepos])); } catch {} };
const esc = v => String(v ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const badgeClass = v => String(v || 'UNKNOWN').toLowerCase().replace(/[^a-z0-9-]+/g, '-');
const watchedRepoSet = () => new Set(Object.keys(state?.repos || {}).map(r => r.toLowerCase()));
const hasActivePrFilter = () => filters.scope !== 'all' || filters.hideDrafts || filters.query.trim().length > 0;
const ts = iso => { const ms = iso ? Date.parse(iso) : NaN; return Number.isFinite(ms) ? ms : NaN; };
const age = iso => {
  const ms = ts(iso), s = Number.isFinite(ms) ? Math.max(0, Math.floor((Date.now() - ms) / 1000)) : -1;
  return s < 0 ? '—' : s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m` : s < 86400 ? `${Math.floor(s / 3600)}h` : `${Math.floor(s / 86400)}d`;
};
const formatUpdated = iso => { const f = age(iso); return f === '—' ? 'Not updated' : `Updated ${f} ago`; };
const safeHref = url => { try { const u = new URL(String(url || '')); return u.protocol === 'https:' ? u.href : null; } catch { return null; } };
const setBanner = (sel, msg = '') => { const el = $(sel); el.hidden = !msg; el.textContent = msg; };
const setStatusNote = (el, text, isError = false) => { el.textContent = text; el.classList.toggle('is-error', isError); };
const countLevels = prs => prs.reduce((c, pr) => ((c[pr.status?.level || 'muted'] = (c[pr.status?.level || 'muted'] || 0) + 1), c), {});
const levelParts = (counts, labels) => labels.flatMap(([k, l]) => counts[k] ? [typeof l === 'function' ? l(counts[k]) : `${counts[k]} ${l}`] : []);

async function withBusy(btn, busyText, fn, restore = true) {
  if (btn.disabled) return;
  const idle = btn.textContent;
  btn.disabled = true; btn.textContent = busyText;
  let ok = false;
  try { const res = await fn(); ok = true; return res; }
  finally { if (restore || !ok) { btn.disabled = false; btn.textContent = idle; } }
}

async function json(url, method = 'GET', body) {
  const res = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
  return data;
}

function matchesFilter(repo, pr) {
  if (filters.hideDrafts && pr.isDraft) return false;
  if (filters.scope === 'error' && pr.status?.level !== 'error') return false;
  if (filters.scope === 'attention' && pr.status?.level !== 'attention' && (pr.review || DEFAULT_REVIEW).level !== 'attention') return false;
  if (filters.scope === 'mine' && (!state?.viewerLogin || pr.author?.login?.toLowerCase() !== state.viewerLogin.toLowerCase())) return false;
  const q = filters.query.trim().toLowerCase();
  return !q || [repo, pr.title, `#${pr.number}`, pr.author?.login ? `@${pr.author.login}` : 'ghost', pr.baseRefName].join(' ').toLowerCase().includes(q);
}

function sortPrs(list) {
  return [...list].sort((a, b) => {
    if (filters.sort === 'number') return (b.number || 0) - (a.number || 0);
    if (filters.sort === 'priority') {
      const rankDiff = (PRIORITY_ORDER[a.status?.level] ?? 99) - (PRIORITY_ORDER[b.status?.level] ?? 99);
      if (rankDiff !== 0) return rankDiff;
    }
    const timeA = ts(a.updatedAt), timeB = ts(b.updatedAt);
    const diff = (Number.isFinite(timeB) ? timeB : -Infinity) - (Number.isFinite(timeA) ? timeA : -Infinity);
    return diff !== 0 ? diff : (b.number || 0) - (a.number || 0);
  });
}

function renderPrRow(pr) {
  const review = pr.review || DEFAULT_REVIEW, href = safeHref(pr.url), tag = href ? 'a' : 'div';
  const linkAttrs = href ? ` href="${esc(href)}" target="_blank" rel="noopener noreferrer"` : '';
  const reasons = Array.isArray(pr.status?.reasons) ? pr.status.reasons.join(' · ') : '';
  const tLabel = plural(pr.unresolvedThreads, 'unresolved thread');
  const threads = pr.unresolvedThreads > 0
    ? `<span class="badge threads" aria-label="${tLabel}" title="${tLabel}"><span aria-hidden="true">💬</span> ${pr.unresolvedThreads}</span>` : '';
  return `<${tag} class="pr"${linkAttrs} title="${esc(reasons)}">
    <span class="title-cell"><span class="title">#${esc(pr.number)} ${esc(pr.title)}</span>${threads}</span>
    <span class="author">@${esc(pr.author?.login || 'ghost')}</span>
    <span class="badge optional" title="Target branch">${esc(pr.baseRefName || '?')}</span>
    <span class="badge ci-${badgeClass(pr.ciState)} optional">CI ${esc(pr.ciState || 'UNKNOWN')}</span>
    <span class="badge pr-${badgeClass(pr.mergeStateStatus)} optional">${esc(pr.mergeStateStatus || 'UNKNOWN')}</span>
    <span class="badge review-${badgeClass(review.level)} optional" title="${esc(review.title)}">${esc(review.label)}</span>
    <span class="status ${badgeClass(pr.status?.level || 'muted')}">${esc(pr.status?.label || 'Unknown')}</span>
    <span class="age" data-time="${esc(pr.updatedAt || '')}">${age(pr.updatedAt)}</span>
  </${tag}>`;
}

function renderTree() {
  if (!state) return;
  const entries = Object.entries(state.repos || {}), hasRepos = entries.length > 0;
  $('#toolbar').hidden = !hasRepos; $('#empty').hidden = hasRepos;
  if (!hasRepos) { $('#tree').innerHTML = ''; $('#noMatches').hidden = true; return; }
  const prFiltered = hasActivePrFilter(), blocks = [];
  let totalVisible = 0;
  for (const [repo, list] of entries) {
    const visible = sortPrs(list.filter(pr => matchesFilter(repo, pr))), repoError = state.repoErrors?.[repo];
    if (filters.hideEmpty && !visible.length && !repoError) continue;
    totalVisible += visible.length;
    const collapsed = collapsedRepos.has(repo);
    const prCount = prFiltered && visible.length !== list.length ? `${visible.length}/${plural(list.length, 'PR')}` : plural(list.length, 'PR');
    const countsText = [prCount, ...levelParts(countLevels(visible), REPO_LABELS)].join(' · ');
    blocks.push(`<article class="repo">
      <h2 class="repo-heading"><button type="button" class="repo-head" data-toggle-repo="${esc(repo)}" aria-expanded="${!collapsed}">
        <span class="repo-name"><span class="chevron" aria-hidden="true">${collapsed ? '▶' : '▼'}</span> ${esc(repo)}</span>
        <span class="counts">${esc(countsText)}</span>
      </button></h2>${repoError ? `<div class="repo-error">${esc(repoError)}</div>` : ''}${visible.length ? `<div class="repo-list"${collapsed ? ' hidden' : ''}>${visible.map(renderPrRow).join('')}</div>` : ''}
    </article>`);
  }
  $('#tree').innerHTML = blocks.join('');
  $('#noMatches').hidden = blocks.length > 0 && (!prFiltered || totalVisible > 0);
}

const clearRefreshBusy = () => { refreshBusy = false; clearTimeout(refreshTimer); refreshTimer = null; };
const syncRefreshButton = () => { const b = $('#refresh'), busy = refreshBusy || Boolean(state?.refreshing); b.disabled = busy; b.textContent = busy ? '↻ Refreshing…' : '↻ Refresh'; };
const setAddBtn = (b, repo, added) => { b.textContent = added ? 'Added' : 'Add'; b.disabled = added; b.setAttribute('aria-label', added ? `${repo} added` : `Add ${repo}`); };

function renderTokenSection() {
  if (!state) return;
  const input = $('#token'), submit = $('#tokenSubmit'), status = $('#tokenStatus');
  input.disabled = submit.disabled = state.tokenManaged || tokenBusy;
  if (state.tokenManaged) return setStatusNote(status, `Token is managed by the deployment${state.viewerLogin ? ` · Connected as @${state.viewerLogin}` : ''}`);
  if (tokenMessage) return setStatusNote(status, tokenMessage.text, tokenMessage.isError);
  setStatusNote(status, state.configured ? (state.viewerLogin ? `Connected as @${state.viewerLogin}` : 'Token configured') : 'No token configured');
}

function renderWatched() {
  if (!state) return;
  const repos = Object.keys(state.repos || {}), key = repos.join('\n');
  if (key !== lastWatchedKey) {
    lastWatchedKey = key;
    $('#watched').innerHTML = repos.length
      ? `<h4>Watched</h4>${repos.map(r => `<div class="repo-option"><span>${esc(r)}</span><button type="button" data-remove="${esc(r)}" aria-label="Remove ${esc(r)}">Remove</button></div>`).join('')}`
      : '';
  }
  const watched = watchedRepoSet();
  $$('#results [data-add]').forEach(btn => {
    const repo = btn.dataset.add || '', isAdded = watched.has(repo.toLowerCase());
    if (isAdded || btn.textContent === 'Added') setAddBtn(btn, repo, isAdded);
  });
}

const updateRelativeTimes = () => $$('[data-time]').forEach(el => {
  if (el.dataset.time) el.textContent = el.dataset.timeKind === 'updated' ? formatUpdated(el.dataset.time) : age(el.dataset.time);
});

function render(next) {
  state = next; clearRefreshBusy();
  const entries = Object.entries(state.repos || {}), prs = entries.flatMap(([, list]) => list);
  const ci = prs.reduce((a, p) => ({ queued: a.queued + (p.checks?.queued || 0), running: a.running + (p.checks?.running || 0) }), { queued: 0, running: 0 });
  const parts = [plural(entries.length, 'repo'), plural(prs.length, 'open PR'), ...levelParts(countLevels(prs), SUMMARY_LABELS)];
  if (ci.queued) parts.push(`${ci.queued} CI queued`);
  if (ci.running) parts.push(`${ci.running} CI running`);
  $('#summary').textContent = parts.join(' · ');
  const freshness = $('#freshness');
  if (state.lastUpdate) { freshness.dataset.time = state.lastUpdate; freshness.textContent = formatUpdated(state.lastUpdate); }
  else { delete freshness.dataset.time; freshness.textContent = 'Not updated'; }
  $('#quota').textContent = state.rateLimit ? `API ${state.rateLimit.remaining}/${state.rateLimit.limit}` : '';
  setBanner('#error', state.lastError || '');
  syncRefreshButton(); renderTree(); renderTokenSection(); renderWatched();
}

function syncToolbarUI() {
  $$('.chip[data-filter]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.filter === filters.scope)));
  $$('.chip[data-toggle]').forEach(b => b.setAttribute('aria-pressed', String(Boolean(filters[b.dataset.toggle]))));
  $('#filterSearch').value = filters.query; $('#sortSelect').value = filters.sort;
}

const closeEvents = () => { clearTimeout(reconnectTimer); reconnectTimer = null; if (eventSource) { eventSource.close(); eventSource = null; } };
const armHideTimer = () => { clearTimeout(hideTimer); hideTimer = setTimeout(() => { pausedByVisibility = true; closeEvents(); }, HIDDEN_PAUSE_MS); };
const scheduleReconnect = () => {
  if (pausedByVisibility || reconnectTimer) return;
  const delay = reconnectDelay;
  reconnectDelay = Math.min(reconnectDelay * 2, RECONNECT_MAX_MS);
  reconnectTimer = setTimeout(() => { reconnectTimer = null; if (!pausedByVisibility) connectEvents(); }, delay);
};

function connectEvents() {
  closeEvents();
  const source = new EventSource('/api/events');
  eventSource = source;
  source.onopen = () => { if (source !== eventSource) return; reconnectDelay = RECONNECT_BASE_MS; setBanner('#connection'); };
  source.onmessage = ev => { if (source !== eventSource) return; try { setBanner('#connection'); render(JSON.parse(ev.data)); } catch {} };
  source.onerror = () => {
    if (source !== eventSource || pausedByVisibility) return;
    setBanner('#connection', 'Connection lost — reconnecting…');
    if (source.readyState === EventSource.CLOSED) { closeEvents(); scheduleReconnect(); }
  };
}

on(document, 'visibilitychange', () => {
  if (document.visibilityState === 'hidden') return armHideTimer();
  clearTimeout(hideTimer); hideTimer = null; updateRelativeTimes();
  if (pausedByVisibility || !eventSource || eventSource.readyState === EventSource.CLOSED) {
    pausedByVisibility = false; reconnectDelay = RECONNECT_BASE_MS;
    setBanner('#connection', 'Reconnecting…'); connectEvents();
  }
});

on('#toolbar', 'click', ev => {
  const f = ev.target.closest('.chip[data-filter]'), t = ev.target.closest('.chip[data-toggle]');
  if (f) filters.scope = f.dataset.filter; else if (t) filters[t.dataset.toggle] = !filters[t.dataset.toggle]; else return;
  syncToolbarUI(); renderTree();
});
on('#filterSearch', 'input', ev => { filters.query = ev.target.value; renderTree(); });
on('#filterSearch', 'keydown', ev => {
  if (ev.key !== 'Escape') return;
  if (filters.query) { ev.preventDefault(); filters.query = ''; $('#filterSearch').value = ''; renderTree(); } else $('#filterSearch').blur();
});
on('#sortSelect', 'change', ev => { filters.sort = ev.target.value; renderTree(); });
on('#resetFilters', 'click', () => { Object.assign(filters, { scope: 'all', hideDrafts: false, hideEmpty: false, query: '' }); syncToolbarUI(); renderTree(); });
on(document, 'keydown', ev => {
  if (ev.key !== '/' || ev.ctrlKey || ev.metaKey || ev.altKey || $('#settingsDialog').open || $('#toolbar').hidden) return;
  if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName) || document.activeElement?.isContentEditable) return;
  ev.preventDefault(); $('#filterSearch').focus(); $('#filterSearch').select();
});
on('#tree', 'click', ev => {
  const btn = ev.target.closest('[data-toggle-repo]');
  if (!btn) return;
  const repo = btn.dataset.toggleRepo, isCollapsed = !collapsedRepos.has(repo);
  if (isCollapsed) collapsedRepos.add(repo); else collapsedRepos.delete(repo);
  saveCollapsedRepos();
  btn.setAttribute('aria-expanded', String(!isCollapsed));
  const chevron = btn.querySelector('.chevron'), list = btn.closest('.repo')?.querySelector('.repo-list');
  if (chevron) chevron.textContent = isCollapsed ? '▶' : '▼';
  if (list) list.hidden = isCollapsed;
});
$$('#settings, .open-settings').forEach(btn => on(btn, 'click', () => {
  tokenMessage = null; setStatusNote($('#addRepoStatus'), ''); renderTokenSection(); $('#settingsDialog').showModal();
}));

on('#refresh', 'click', async () => {
  if (refreshBusy) return;
  refreshBusy = true; syncRefreshButton();
  let waitForPush = false;
  try {
    const data = await json('/api/refresh', 'POST');
    setBanner('#error', state?.lastError || '');
    if (data?.refreshing && eventSource?.readyState === EventSource.OPEN) {
      waitForPush = true; clearTimeout(refreshTimer);
      refreshTimer = setTimeout(() => { clearRefreshBusy(); syncRefreshButton(); }, REFRESH_TIMEOUT_MS);
    }
  } catch (err) { setBanner('#error', state?.lastError || err.message); }
  finally { if (!waitForPush) clearRefreshBusy(); syncRefreshButton(); }
});

on('#tokenForm', 'submit', async ev => {
  ev.preventDefault();
  const submit = $('#tokenSubmit'), input = $('#token');
  if (tokenBusy || submit.disabled || state?.tokenManaged) return;
  tokenBusy = true; input.disabled = true;
  try {
    await withBusy(submit, 'Saving…', async () => {
      const data = await json('/api/token', 'POST', { token: input.value });
      input.value = ''; tokenMessage = { text: `Connected as @${data.login}`, isError: false };
    });
  } catch (err) { tokenMessage = { text: err.message, isError: true }; }
  finally { tokenBusy = false; renderTokenSection(); }
});

on('#addRepoForm', 'submit', async ev => {
  ev.preventDefault();
  const btn = $('#addRepoBtn'), input = $('#repoInput'), status = $('#addRepoStatus');
  if (btn.disabled) return;
  const repository = input.value.trim();
  if (!/^[^/\s]+\/[^/\s]+$/.test(repository)) return setStatusNote(status, 'Use owner/repository', true);
  setStatusNote(status, '');
  await withBusy(btn, 'Adding…', async () => {
    await json('/api/repositories', 'POST', { repository });
    input.value = ''; setStatusNote(status, `Added ${repository}`);
  }).catch(err => setStatusNote(status, err.message, true));
});

on('#searchForm', 'submit', async ev => {
  ev.preventDefault();
  const btn = $('#searchBtn'), results = $('#results');
  if (btn.disabled) return;
  results.textContent = 'Searching…';
  await withBusy(btn, 'Searching…', async () => {
    const repos = (await json(`/api/repositories/search?q=${encodeURIComponent($('#search').value)}`)).filter(r => r?.nameWithOwner);
    const watched = watchedRepoSet();
    results.innerHTML = repos.length ? repos.map(repo => {
      const name = repo.nameWithOwner, isAdded = watched.has(name.toLowerCase());
      return `<div class="repo-option"><span>${esc(name)}${repo.isPrivate ? ' 🔒' : ''}</span><button type="button" data-add="${esc(name)}" aria-label="${esc(isAdded ? `${name} added` : `Add ${name}`)}"${isAdded ? ' disabled' : ''}>${isAdded ? 'Added' : 'Add'}</button></div>`;
    }).join('') : 'No repositories found';
  }).catch(err => { results.textContent = err.message; });
});

on('#results', 'click', async ev => {
  const btn = ev.target.closest('[data-add]'), repository = btn?.dataset.add;
  if (!btn || !repository) return;
  await withBusy(btn, 'Adding…', async () => {
    await json('/api/repositories', 'POST', { repository });
    setAddBtn(btn, repository, true); setStatusNote($('#addRepoStatus'), '');
  }, false).catch(err => setStatusNote($('#addRepoStatus'), err.message, true));
});

on('#watched', 'click', async ev => {
  const btn = ev.target.closest('[data-remove]'), [owner, name] = (btn?.dataset.remove || '').split('/');
  if (!btn || !owner || !name) return;
  await withBusy(btn, 'Removing…', () => json(`/api/repositories/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`, 'DELETE'), false)
    .catch(err => setStatusNote($('#addRepoStatus'), err.message, true));
});

connectEvents();
if (document.visibilityState === 'hidden') armHideTimer();
setInterval(updateRelativeTimes, RELATIVE_TICK_MS);
