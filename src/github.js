const API = 'https://api.github.com/graphql';
const DEFAULT_TIMEOUT_MS = 15_000;
const QUEUED = new Set(['QUEUED', 'WAITING', 'REQUESTED', 'PENDING']);

function summarizeChecks(rollup) {
  let queued = 0;
  let running = 0;
  for (const node of rollup?.contexts?.nodes ?? []) {
    if (node.status) { if (QUEUED.has(node.status)) queued += 1; else if (node.status === 'IN_PROGRESS') running += 1; }
    else if (node.state === 'PENDING') queued += 1;
  }
  return { total: rollup?.contexts?.totalCount ?? 0, queued, running };
}

async function query(token, query, variables = {}, options = {}) {
  const { timeoutMs, signal } = options ?? {};
  const ms = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(Math.trunc(timeoutMs), 2_147_483_647) : DEFAULT_TIMEOUT_MS;
  const timeout = AbortSignal.timeout(ms);
  const response = await fetch(API, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'User-Agent': 'pr-radar' },
    body: JSON.stringify({ query, variables }),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout
  });
  let body;
  try { body = JSON.parse(await response.text()); } catch {}
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new Error(`GitHub returned ${response.status} (non-JSON response)`);
  }
  const hasErrors = Array.isArray(body.errors) && body.errors.length > 0;
  const errors = hasErrors ? body.errors.map(e => e?.message || e?.type).filter(Boolean).join('; ') : '';
  if (!response.ok || hasErrors) {
    throw new Error(errors || (body.message ? `GitHub returned ${response.status}: ${body.message}` : `GitHub returned ${response.status}`));
  }
  if (!body.data || typeof body.data !== 'object' || Array.isArray(body.data)) {
    throw new Error(`GitHub returned ${response.status} without GraphQL data`);
  }
  return body.data;
}

export async function viewer(token, options) {
  return query(token, `query { viewer { login } rateLimit { remaining limit resetAt } }`, {}, options);
}

export async function searchRepositories(token, term, options) {
  const data = await query(token, `query($query:String!) { search(type:REPOSITORY, query:$query, first:20) { nodes { ... on Repository { nameWithOwner isPrivate url } } } rateLimit { remaining limit resetAt } }`, { query: `${term} in:name` }, options);
  return data;
}

const MAX_PR_PAGES = 4;
const PR_PAGE_SIZE = 50;

const PR_FIELDS = `
  number title url isDraft updatedAt
  baseRefName
  author { login }
  mergeable mergeStateStatus reviewDecision
  reviewRequests(first:20) {
    nodes {
      requestedReviewer {
        __typename
        ... on User { login }
        ... on Bot { login }
        ... on Team { slug organization { login } }
      }
    }
  }
  statusCheckRollup {
    state
    contexts(first:100) {
      totalCount
      nodes {
        ... on CheckRun { status }
        ... on StatusContext { state }
      }
    }
  }
  reviewThreads(first:100) { nodes { isResolved isOutdated } }
`;

function mapPr(pr) {
  return {
    ...pr,
    ciState: pr.statusCheckRollup?.state ?? 'NONE',
    checks: summarizeChecks(pr.statusCheckRollup),
    reviewRequests: (pr.reviewRequests?.nodes ?? []).map(node => {
      const r = node?.requestedReviewer;
      if (r?.login) return { type: r.__typename === 'Bot' ? 'bot' : 'user', login: r.login };
      if (r?.slug) return { type: 'team', login: r.organization?.login ? `${r.organization.login}/${r.slug}` : r.slug };
      return null;
    }).filter(Boolean),
    unresolvedThreads: (pr.reviewThreads?.nodes ?? []).filter(t => t && !t.isResolved && !t.isOutdated).length,
    statusCheckRollup: undefined,
    reviewThreads: undefined
  };
}

export async function fetchPullRequests(token, nameWithOwner, options) {
  const [owner, name] = nameWithOwner.split('/');
  if (!owner || !name) throw new Error('Repository must be owner/name');
  const prs = [];
  let rateLimit = null;
  let cursor = null;
  let pages = 0;
  do {
    const data = await query(token, `query($owner:String!,$name:String!,$cursor:String) {
      repository(owner:$owner,name:$name) {
        pullRequests(states:OPEN,first:${PR_PAGE_SIZE},after:$cursor,orderBy:{field:UPDATED_AT,direction:DESC}) {
          pageInfo { hasNextPage endCursor }
          nodes {${PR_FIELDS}
          }
        }
      }
      rateLimit { remaining limit resetAt }
    }`, { owner, name, cursor }, options);
    if (!data.repository) throw new Error(`Repository ${nameWithOwner} not found or inaccessible`);
    const connection = data.repository.pullRequests;
    prs.push(...connection.nodes.filter(Boolean).map(mapPr));
    rateLimit = data.rateLimit;
    cursor = connection.pageInfo.hasNextPage ? connection.pageInfo.endCursor : null;
    pages += 1;
  } while (cursor && pages < MAX_PR_PAGES);
  if (cursor) console.warn(`${nameWithOwner}: more open PRs than ${MAX_PR_PAGES * PR_PAGE_SIZE}; stopping pagination`);
  return { prs, rateLimit };
}
