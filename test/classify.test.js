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
test('ciState NONE, EXPECTED, and undefined',()=>{
  assert.deepEqual(classify({...base,ciState:'NONE'},now),{level:'ready',label:'Ready to merge',reasons:[]});
  assert.deepEqual(classify({...base,ciState:'NONE',mergeStateStatus:'BLOCKED'},now),{level:'waiting',label:'Waiting',reasons:['GitHub reports blocked']});
  for(const ciState of ['EXPECTED',undefined]) assert.deepEqual(classify({...base,ciState},now),{level:'waiting',label:'Waiting',reasons:['checks expected']});
});
test('mergeStateStatus UNSTABLE and HAS_HOOKS wait',()=>{
  assert.deepEqual(classify({...base,mergeStateStatus:'UNSTABLE'},now),{level:'waiting',label:'Waiting',reasons:['checks unstable']});
  assert.deepEqual(classify({...base,mergeStateStatus:'HAS_HOOKS'},now),{level:'waiting',label:'Waiting',reasons:['pre-receive hooks pending']});
});
test('draft stays muted with blockers or viewer review request',()=>{
  assert.deepEqual(classify({...base,isDraft:true,ciState:'FAILURE',mergeable:'CONFLICTING'},now),{level:'muted',label:'Draft',reasons:['draft','CI failure','merge conflict']});
  assert.deepEqual(classify({...base,isDraft:true,reviewDecision:'REVIEW_REQUIRED',reviewRequests:[{type:'user',login:'insoln'}]},now,24,'insoln'),{level:'muted',label:'Draft',reasons:['draft']});
});
test('attention keeps waiting reasons without duplicating review title',()=>{
  const pr={...base,reviewDecision:'REVIEW_REQUIRED',reviewRequests:[{type:'user',login:'insoln'}],ciState:'PENDING',mergeStateStatus:'BEHIND',unresolvedThreads:2};
  assert.deepEqual(classify(pr,now,24,'insoln'),{level:'attention',label:'Needs your review',reasons:['Review requested from @insoln','CI running','branch behind base','2 unresolved threads']});
});
test('bot reviewers appear after users and teams and never trigger personal review',()=>{
  assert.deepEqual(reviewStatus({...base,reviewDecision:'REVIEW_REQUIRED',reviewRequests:[{type:'bot',login:'copilot'}]},'copilot'),{level:'requested',label:'REVIEW @copilot',title:'Waiting for @copilot'});
  assert.deepEqual(reviewStatus({...base,reviewDecision:'REVIEW_REQUIRED',reviewRequests:[{type:'bot',login:'copilot'},{type:'team',login:'org/eng'},{type:'user',login:'alice'}]},'insoln'),{level:'requested',label:'REVIEW @alice +2',title:'Waiting for @alice, @org/eng, @copilot'});
});
