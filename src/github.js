const API = 'https://api.github.com/graphql';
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

async function query(token, query, variables = {}) {
  const response = await fetch(API, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'User-Agent': 'github-dashboard' },
    body: JSON.stringify({ query, variables })
  });
  const body = await response.json();
  if (!response.ok || body.errors) throw new Error(body.errors?.map(e => e.message).join('; ') || `GitHub returned ${response.status}`);
  return body.data;
}

export async function viewer(token) {
  return query(token, `query { viewer { login } rateLimit { remaining limit resetAt } }`);
}

export async function searchRepositories(token, term) {
  const data = await query(token, `query($query:String!) { search(type:REPOSITORY, query:$query, first:20) { nodes { ... on Repository { nameWithOwner isPrivate url } } } rateLimit { remaining limit resetAt } }`, { query: `${term} in:name` });
  return data;
}

const MAX_PR_PAGES = 4;
const PR_PAGE_SIZE = 50;

const PR_FIELDS = `
  number title url isDraft updatedAt createdAt headRefOid
  baseRefName
  author { login avatarUrl }
  mergeable mergeStateStatus reviewDecision
  reviewRequests(first:20) {
    nodes {
      requestedReviewer {
        ... on User { login }
        ... on Team { name slug organization { login } }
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
    ciState: pr.statusCheckRollup?.state ?? 'EXPECTED',
    checks: summarizeChecks(pr.statusCheckRollup),
    reviewRequests: pr.reviewRequests.nodes.map(({ requestedReviewer }) => {
      if (requestedReviewer?.login) return { type: 'user', login: requestedReviewer.login };
      if (requestedReviewer?.slug) return { type: 'team', login: `${requestedReviewer.organization.login}/${requestedReviewer.slug}` };
      return null;
    }).filter(Boolean),
    unresolvedThreads: pr.reviewThreads.nodes.filter(t => !t.isResolved && !t.isOutdated).length,
    statusCheckRollup: undefined,
    reviewThreads: undefined
  };
}

export async function fetchPullRequests(token, nameWithOwner) {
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
    }`, { owner, name, cursor });
    if (!data.repository) throw new Error(`Repository ${nameWithOwner} not found or inaccessible`);
    const connection = data.repository.pullRequests;
    prs.push(...connection.nodes.map(mapPr));
    rateLimit = data.rateLimit;
    cursor = connection.pageInfo.hasNextPage ? connection.pageInfo.endCursor : null;
    pages += 1;
  } while (cursor && pages < MAX_PR_PAGES);
  if (cursor) console.warn(`${nameWithOwner}: more open PRs than ${MAX_PR_PAGES * PR_PAGE_SIZE}; stopping pagination`);
  return { prs, rateLimit };
}
