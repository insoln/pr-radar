import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchPullRequests, viewer } from '../src/github.js';

const realFetch = globalThis.fetch;
const mockFetch = (t, impl) => { globalThis.fetch = impl; t.after(() => { globalThis.fetch = realFetch; }); };
const jsonResponse = (payload, status = 200) => new Response(JSON.stringify(payload), { status, headers: { 'Content-Type': 'application/json' } });

const prNode = (number, overrides = {}) => ({
  number, title: `PR #${number}`, url: `https://github.com/octo/repo/pull/${number}`, isDraft: false, updatedAt: '2026-08-28T11:00:00Z',
  baseRefName: 'main', author: { login: 'octocat' }, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', reviewDecision: 'APPROVED',
  reviewRequests: { nodes: [] }, statusCheckRollup: { state: 'SUCCESS', contexts: { totalCount: 1, nodes: [] } }, reviewThreads: { nodes: [] }, ...overrides
});
const prPage = (nodes, { hasNextPage = false, endCursor = null, remaining = 4999 } = {}) => jsonResponse({
  data: { repository: { pullRequests: { pageInfo: { hasNextPage, endCursor }, nodes } }, rateLimit: { remaining, limit: 5000, resetAt: '2026-08-28T12:00:00Z' } }
});
const mockHangingFetch = t => mockFetch(t, (_url, init) => new Promise((_resolve, reject) => {
  assert.ok(init.signal instanceof AbortSignal);
  if (init.signal.aborted) return reject(init.signal.reason);
  const keepAlive = setTimeout(() => {}, 10_000);
  const cleanup = () => clearTimeout(keepAlive);
  t.after(cleanup);
  init.signal.addEventListener('abort', () => { cleanup(); reject(init.signal.reason); }, { once: true });
}));

test('sends pr-radar User-Agent and streamlined GraphQL fields', async t => {
  let captured;
  mockFetch(t, async (_url, init) => { captured = init; return prPage([]); });
  await fetchPullRequests('tok', 'octo/repo');
  assert.equal(captured.headers['User-Agent'], 'pr-radar');
  const { query } = JSON.parse(captured.body);
  for (const dropped of [/\bavatarUrl\b/, /\bcreatedAt\b/, /\bheadRefOid\b/, /\bon Team\s*\{[^}]*\bname\b/]) assert.doesNotMatch(query, dropped);
  for (const required of [/\.\.\.\s+on\s+Bot\s*\{\s*login\s*\}/, /\b__typename\b/]) assert.match(query, required);
});

test('aborts on timeoutMs and external AbortSignal', async t => {
  mockHangingFetch(t);
  await assert.rejects(() => viewer('tok', { timeoutMs: 25 }), err => err?.name === 'TimeoutError');
  const controller = new AbortController();
  const pending = viewer('tok', { timeoutMs: 0, signal: controller.signal });
  controller.abort(new Error('cancelled by caller'));
  await assert.rejects(() => pending, /cancelled by caller/);
});

test('handles non-JSON, empty, GraphQL error, and missing-data responses', async t => {
  const cases = [
    [() => new Response('<html>502</html>', { status: 502 }), /502/],
    [() => new Response('', { status: 502 }), /502/],
    [() => new Response('not json', { status: 200 }), /200/],
    [() => jsonResponse({ errors: [{ message: 'Bad credentials' }] }), /Bad credentials/],
    [() => jsonResponse({ errors: [null, { type: 'FORBIDDEN' }] }), /FORBIDDEN/],
    [() => jsonResponse({ errors: [{}] }), /200/],
    [() => jsonResponse({}), /without GraphQL data/]
  ];
  for (const [respond, expected] of cases) {
    mockFetch(t, async () => respond());
    await assert.rejects(() => viewer('tok'), err => !(err instanceof SyntaxError) && expected.test(err.message));
  }
});

test('maps null rollup, Bot/Team/User reviewers, and null list entries', async t => {
  mockFetch(t, async () => prPage([null, prNode(42, {
    statusCheckRollup: null,
    reviewRequests: { nodes: [
      null, { requestedReviewer: null }, { requestedReviewer: { __typename: 'User', login: 'alice' } },
      { requestedReviewer: { __typename: 'Bot', login: 'copilot' } },
      { requestedReviewer: { __typename: 'Team', slug: 'backend', organization: { login: 'octo' } } },
      { requestedReviewer: { __typename: 'Team', slug: 'fallback', organization: null } }
    ] },
    reviewThreads: { nodes: [null, { isResolved: false, isOutdated: false }, { isResolved: true, isOutdated: false }, { isResolved: false, isOutdated: true }] }
  })]));
  const { prs: [pr, ...rest] } = await fetchPullRequests('tok', 'octo/repo');
  assert.equal(rest.length, 0);
  assert.deepEqual({ ciState: pr.ciState, checks: pr.checks, reviewRequests: pr.reviewRequests, unresolvedThreads: pr.unresolvedThreads }, {
    ciState: 'NONE', checks: { total: 0, queued: 0, running: 0 }, unresolvedThreads: 1,
    reviewRequests: [{ type: 'user', login: 'alice' }, { type: 'bot', login: 'copilot' }, { type: 'team', login: 'octo/backend' }, { type: 'team', login: 'fallback' }]
  });
});

test('paginates pull requests and caps at MAX_PR_PAGES', async t => {
  const cursors = [];
  const warn = t.mock.method(console, 'warn', () => {});
  mockFetch(t, async (_url, init) => {
    cursors.push(JSON.parse(init.body).variables.cursor);
    const p = cursors.length;
    return prPage([prNode(p)], { hasNextPage: true, endCursor: `cursor-${p}`, remaining: 5000 - p });
  });
  const { prs, rateLimit } = await fetchPullRequests('tok', 'octo/repo');
  assert.deepEqual(cursors, [null, 'cursor-1', 'cursor-2', 'cursor-3']);
  assert.deepEqual(prs.map(p => p.number), [1, 2, 3, 4]);
  assert.equal(rateLimit.remaining, 4996);
  assert.equal(warn.mock.callCount(), 1);
  assert.match(warn.mock.calls[0].arguments[0], /octo\/repo/);
});
