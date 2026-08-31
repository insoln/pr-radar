import test from 'node:test';
import assert from 'node:assert/strict';
import { managedToken, resolveToken, tokenMutationError } from '../src/token-policy.js';

test('managed token is trimmed and takes precedence', () => {
  const managed = managedToken('  managed-secret  ');
  assert.equal(resolveToken(managed, 'persisted-secret'), 'managed-secret');
});

test('persisted token is used without a managed token', () => {
  assert.equal(resolveToken(managedToken(''), 'persisted-secret'), 'persisted-secret');
});

test('missing token resolves to null', () => {
  assert.equal(resolveToken('', null), null);
});

test('managed mode rejects token mutation without exposing the token', () => {
  const secret = managedToken('managed-secret');
  const error = tokenMutationError(secret);
  assert.equal(error, 'Token is managed by the deployment');
  assert.equal(error.includes(secret), false);
});
