export function managedToken(value) {
  return String(value || '').trim();
}

export function resolveToken(managed, persisted) {
  return managed || persisted || null;
}

export function tokenMutationError(managed) {
  return managed ? 'Token is managed by the deployment' : null;
}
