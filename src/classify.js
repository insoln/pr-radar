const FAILURE = new Set(['FAILURE', 'ERROR']);

export function reviewStatus(pr, viewerLogin) {
  const requests = pr.reviewRequests ?? [];
  const users = requests.filter(request => request.type === 'user').map(request => request.login);
  const teams = requests.filter(request => request.type === 'team').map(request => request.login);
  const bots = requests.filter(request => request.type === 'bot').map(request => request.login);
  const requestedFromViewer = Boolean(viewerLogin) && users.some(login => login.toLowerCase() === viewerLogin.toLowerCase());

  if (pr.reviewDecision === 'CHANGES_REQUESTED') return { level: 'error', label: 'CHANGES REQUESTED', title: 'Changes requested' };
  if (requestedFromViewer) return { level: 'attention', label: 'YOUR REVIEW', title: `Review requested from @${viewerLogin}` };
  if (pr.reviewDecision === 'APPROVED') return { level: 'ready', label: 'APPROVED', title: 'Required review approved' };
  if (users.length || teams.length || bots.length) {
    const reviewers = [...users, ...teams, ...bots].map(login => `@${login}`);
    return { level: 'requested', label: `REVIEW ${reviewers[0]}${reviewers.length > 1 ? ` +${reviewers.length - 1}` : ''}`, title: `Waiting for ${reviewers.join(', ')}` };
  }
  if (pr.reviewDecision === 'REVIEW_REQUIRED') return { level: 'waiting', label: 'REVIEW REQUIRED', title: 'Review required; no reviewer is currently requested' };
  return { level: 'muted', label: 'NO REVIEW', title: 'No review required' };
}

export function classify(pr, now = Date.now(), staleHours = 24, viewerLogin = null) {
  const reasons = [];
  const ci = pr.ciState ?? 'EXPECTED';
  const merge = pr.mergeable ?? 'UNKNOWN';
  const state = pr.mergeStateStatus ?? 'UNKNOWN';
  const review = pr.reviewDecision;
  const personalReview = reviewStatus(pr, viewerLogin);

  if (FAILURE.has(ci)) reasons.push(`CI ${ci.toLowerCase()}`);
  if (merge === 'CONFLICTING' || state === 'DIRTY') reasons.push('merge conflict');
  if (review === 'CHANGES_REQUESTED') reasons.push('changes requested');
  if (pr.isDraft) return { level: 'muted', label: 'Draft', reasons: ['draft', ...reasons] };
  if (reasons.length) return { level: 'error', label: 'Needs action', reasons };

  if (personalReview.level === 'attention' || review === 'REVIEW_REQUIRED') reasons.push(personalReview.title);
  if (ci === 'PENDING' || ci === 'EXPECTED') reasons.push(ci === 'PENDING' ? 'CI running' : 'checks expected');
  if (merge === 'UNKNOWN' || state === 'UNKNOWN') reasons.push('merge state unknown');
  if (state === 'BEHIND') reasons.push('branch behind base');
  if (state === 'BLOCKED') reasons.push('GitHub reports blocked');
  if (state === 'UNSTABLE') reasons.push('checks unstable');
  if (state === 'HAS_HOOKS') reasons.push('pre-receive hooks pending');
  if (pr.unresolvedThreads > 0) reasons.push(`${pr.unresolvedThreads} unresolved thread${pr.unresolvedThreads === 1 ? '' : 's'}`);
  if (personalReview.level === 'attention') return { level: 'attention', label: 'Needs your review', reasons };
  if (reasons.length) return { level: 'waiting', label: 'Waiting', reasons };

  const activity = new Date(pr.updatedAt).getTime();
  const stale = Number.isFinite(activity) && now - activity >= staleHours * 3_600_000;
  if (stale) return { level: 'stale', label: 'Ready · stale', reasons: [`no activity for ${staleHours}h`] };
  return { level: 'ready', label: 'Ready to merge', reasons: [] };
}
