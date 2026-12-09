import test from 'node:test';
import assert from 'node:assert/strict';
import { classify, reviewStatus } from '../src/classify.js';
const base={ciState:'SUCCESS',mergeable:'MERGEABLE',mergeStateStatus:'CLEAN',reviewDecision:'APPROVED',reviewRequests:[],unresolvedThreads:0,isDraft:false,updatedAt:'2026-08-28T11:00:00Z'};
const now=new Date('2026-08-28T12:00:00Z').getTime();
test('failed CI takes priority',()=>assert.equal(classify({...base,ciState:'FAILURE'},now).level,'error'));
test('conflicts need action',()=>assert.equal(classify({...base,mergeable:'CONFLICTING'},now).level,'error'));
test('required review is waiting',()=>assert.equal(classify({...base,reviewDecision:'REVIEW_REQUIRED'},now).level,'waiting'));
test('pending CI is waiting',()=>assert.equal(classify({...base,ciState:'PENDING'},now).level,'waiting'));
test('draft is muted',()=>assert.equal(classify({...base,isDraft:true},now).level,'muted'));
test('ready is green',()=>assert.equal(classify(base,now).level,'ready'));
test('ready older than 24h is stale',()=>assert.equal(classify({...base,updatedAt:'2026-08-27T11:59:00Z'},now).level,'stale'));
test('review requested from viewer needs personal attention',()=>{
  const pr={...base,reviewDecision:'REVIEW_REQUIRED',reviewRequests:[{type:'user',login:'insoln'}]};
  assert.equal(reviewStatus(pr,'insoln').label,'YOUR REVIEW');
  assert.equal(classify(pr,now,24,'insoln').level,'attention');
});
test('review requested from another user is waiting',()=>{
  const pr={...base,reviewDecision:'REVIEW_REQUIRED',reviewRequests:[{type:'user',login:'alice'}]};
  assert.equal(reviewStatus(pr,'insoln').label,'REVIEW @alice');
  assert.equal(classify(pr,now,24,'insoln').level,'waiting');
});
test('multiple requested reviewers are summarized',()=>{
  const pr={...base,reviewDecision:'REVIEW_REQUIRED',reviewRequests:[{type:'user',login:'alice'},{type:'team',login:'example/backend'}]};
  assert.equal(reviewStatus(pr,'insoln').label,'REVIEW @alice +1');
});
test('team review request is not treated as personal',()=>{
  const pr={...base,reviewDecision:'REVIEW_REQUIRED',reviewRequests:[{type:'team',login:'example/backend'}]};
  assert.equal(reviewStatus(pr,'insoln').level,'requested');
});
test('ciState NONE does not block ready PRs when merge state is clean',()=>{
  const result=classify({...base,ciState:'NONE'},now);
  assert.equal(result.level,'ready');
  assert.deepEqual(result.reasons,[]);
});
test('ciState NONE still waits when mergeStateStatus is BLOCKED',()=>{
  const result=classify({...base,ciState:'NONE',mergeStateStatus:'BLOCKED'},now);
  assert.equal(result.level,'waiting');
  assert.deepEqual(result.reasons,['GitHub reports blocked']);
});
test('ciState EXPECTED and undefined still wait for checks expected',()=>{
  assert.deepEqual(classify({...base,ciState:'EXPECTED'},now).reasons,['checks expected']);
  const {ciState:_unused,...withoutCi}=base;
  assert.deepEqual(classify(withoutCi,now).reasons,['checks expected']);
});
test('mergeStateStatus UNSTABLE and HAS_HOOKS classify as waiting',()=>{
  const unstable=classify({...base,mergeStateStatus:'UNSTABLE'},now);
  assert.equal(unstable.level,'waiting');
  assert.deepEqual(unstable.reasons,['checks unstable']);
  const hooks=classify({...base,mergeStateStatus:'HAS_HOOKS'},now);
  assert.equal(hooks.level,'waiting');
  assert.deepEqual(hooks.reasons,['pre-receive hooks pending']);
});
test('draft PR stays muted even with failing CI or merge conflicts',()=>{
  const result=classify({...base,isDraft:true,ciState:'FAILURE',mergeable:'CONFLICTING'},now);
  assert.equal(result.level,'muted');
  assert.equal(result.label,'Draft');
  assert.deepEqual(result.reasons,['draft','CI failure','merge conflict']);
});
test('attention preserves waiting reasons without duplicating review title',()=>{
  const pr={
    ...base,
    reviewDecision:'REVIEW_REQUIRED',
    reviewRequests:[{type:'user',login:'insoln'}],
    ciState:'PENDING',
    mergeStateStatus:'BEHIND',
    unresolvedThreads:2
  };
  const result=classify(pr,now,24,'insoln');
  assert.equal(result.level,'attention');
  assert.equal(result.label,'Needs your review');
  assert.deepEqual(result.reasons,[
    'Review requested from @insoln',
    'CI running',
    'branch behind base',
    '2 unresolved threads'
  ]);
});
