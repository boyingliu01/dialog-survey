// @no-test-required: covered by tests/admin-plan-route-csrf.test.ts (browserPlanMutationGuard admin-key branch)
/** True when the caller authenticated with an admin API key. */
export function isAdminApiKey(request: {
  user?: { apiKeyId?: string; role?: string };
}): boolean {
  return Boolean(request.user?.apiKeyId) && request.user?.role === 'admin';
}
