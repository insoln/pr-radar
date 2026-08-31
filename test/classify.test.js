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
