import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchPullRequests, viewer } from '../src/github.js';

const realFetch = globalThis.fetch;

function mockFetch(t, impl) {
  globalThis.fetch = impl;
  t.after(() => { globalThis.fetch = realFetch; });
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

function prNode(number, overrides = {}) {
  return {
    number,
    title: `PR #${number}`,
    url: `https://github.com/octo/repo/pull/${number}`,
    isDraft: false,
    updatedAt: '2026-08-28T11:00:00Z',
    baseRefName: 'main',
    author: { login: 'octocat' },
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    reviewDecision: 'APPROVED',
    reviewRequests: { nodes: [] },
    statusCheckRollup: { state: 'SUCCESS', contexts: { totalCount: 1, nodes: [] } },
    reviewThreads: { nodes: [] },
    ...overrides
  };
}

test('sends pr-radar User-Agent and omits unused GraphQL fields', async t => {
  let captured;
  mockFetch(t, async (_url, init) => {
    captured = init;
    return jsonResponse({
      data: {
        repository: { pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } },
        rateLimit: { remaining: 4999, limit: 5000, resetAt: '2026-08-28T12:00:00Z' }
      }
    });
  });

  await fetchPullRequests('tok', 'octo/repo');
  assert.equal(captured.headers['User-Agent'], 'pr-radar');
  const { query } = JSON.parse(captured.body);
  assert.doesNotMatch(query, /\bavatarUrl\b/);
  assert.doesNotMatch(query, /\bcreatedAt\b/);
  assert.doesNotMatch(query, /\bheadRefOid\b/);
  assert.match(query, /\.\.\.\s+on\s+Bot\s*\{\s*login\s*\}/);
  assert.match(query, /\b__typename\b/);
});

test('aborts hung request when timeoutMs elapses', async t => {
  mockFetch(t, (_url, init) => new Promise((_resolve, reject) => {
    assert.ok(init.signal instanceof AbortSignal);
    if (init.signal.aborted) return reject(init.signal.reason);
    init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
  }));

  await assert.rejects(
    () => viewer('tok', { timeoutMs: 25 }),
    err => err?.name === 'TimeoutError'
  );
});

test('combines external AbortSignal with request timeout', async t => {
  const controller = new AbortController();
  mockFetch(t, (_url, init) => new Promise((_resolve, reject) => {
    assert.ok(init.signal instanceof AbortSignal);
    if (init.signal.aborted) return reject(init.signal.reason);
    init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
  }));

  const pending = viewer('tok', { timeoutMs: 5_000, signal: controller.signal });
  controller.abort(new Error('cancelled by caller'));
  await assert.rejects(() => pending, /cancelled by caller/);
});

test('handles non-JSON 502 error response cleanly with HTTP status', async t => {
  mockFetch(t, async () => new Response('<html><body>502 Bad Gateway</body></html>', {
    status: 502,
    headers: { 'Content-Type': 'text/html' }
  }));

  await assert.rejects(
    () => viewer('tok'),
    err => {
      assert.equal(err instanceof SyntaxError, false);
      assert.match(err.message, /502/);
      return true;
    }
  );
});

test('handles non-JSON 200 response cleanly', async t => {
  mockFetch(t, async () => new Response('not json', { status: 200 }));
  await assert.rejects(
    () => viewer('tok'),
    err => !(err instanceof SyntaxError) && /200/.test(err.message)
  );
});

test('surfaces GraphQL error messages', async t => {
  mockFetch(t, async () => jsonResponse({ errors: [{ message: 'Bad credentials' }] }, 200));
  await assert.rejects(() => viewer('tok'), /Bad credentials/);
});

test('maps null statusCheckRollup to NONE and handles Bot, Team, and User review requests', async t => {
  mockFetch(t, async () => jsonResponse({
    data: {
      repository: {
        pullRequests: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [
            prNode(42, {
              statusCheckRollup: null,
              reviewRequests: {
                nodes: [
                  { requestedReviewer: { __typename: 'User', login: 'alice' } },
                  { requestedReviewer: { __typename: 'Bot', login: 'copilot-pull-request-reviewer' } },
                  { requestedReviewer: { __typename: 'Team', name: 'Backend', slug: 'backend', organization: { login: 'octo' } } },
                  { requestedReviewer: { __typename: 'Team', name: 'Fallback', slug: 'fallback', organization: null } },
                  { requestedReviewer: null }
                ]
              },
              reviewThreads: {
                nodes: [
                  { isResolved: false, isOutdated: false },
                  { isResolved: true, isOutdated: false },
                  { isResolved: false, isOutdated: true }
                ]
              }
            })
          ]
        }
      },
      rateLimit: { remaining: 4990, limit: 5000, resetAt: '2026-08-28T12:00:00Z' }
    }
  }));

  const { prs } = await fetchPullRequests('tok', 'octo/repo');
  assert.equal(prs.length, 1);
  assert.equal(prs[0].ciState, 'NONE');
  assert.deepEqual(prs[0].checks, { total: 0, queued: 0, running: 0 });
  assert.deepEqual(prs[0].reviewRequests, [
    { type: 'user', login: 'alice' },
    { type: 'bot', login: 'copilot-pull-request-reviewer' },
    { type: 'team', login: 'octo/backend' },
    { type: 'team', login: 'fallback' }
  ]);
  assert.equal(prs[0].unresolvedThreads, 1);
});

test('paginates pull requests and caps at MAX_PR_PAGES', async t => {
  const cursors = [];
  const warnings = [];
  const origWarn = console.warn;
  console.warn = msg => warnings.push(msg);
  t.after(() => { console.warn = origWarn; });

  mockFetch(t, async (_url, init) => {
    const { variables } = JSON.parse(init.body);
    cursors.push(variables.cursor);
    const page = cursors.length;
    return jsonResponse({
      data: {
        repository: {
          pullRequests: {
            pageInfo: { hasNextPage: true, endCursor: `cursor-${page}` },
            nodes: [prNode(page)]
          }
        },
        rateLimit: { remaining: 5000 - page, limit: 5000, resetAt: '2026-08-28T12:00:00Z' }
      }
    });
  });

  const { prs, rateLimit } = await fetchPullRequests('tok', 'octo/repo');
  assert.deepEqual(cursors, [null, 'cursor-1', 'cursor-2', 'cursor-3']);
  assert.deepEqual(prs.map(p => p.number), [1, 2, 3, 4]);
  assert.equal(rateLimit.remaining, 4996);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /octo\/repo/);
});
