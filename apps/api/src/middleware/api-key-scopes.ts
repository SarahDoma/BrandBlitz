// Personal API key scopes (#1480).
//
// A key may only call the GET routes that belong to one of its scopes. Routes
// are matched by the end of the request path so the check does not depend on
// the prefix the API is mounted under.

export const API_KEY_SCOPES = ["read:stats"] as const;
export type ApiKeyScope = (typeof API_KEY_SCOPES)[number];

/** Scope assigned to keys created without an explicit scope list. */
export const DEFAULT_API_KEY_SCOPES: ApiKeyScope[] = ["read:stats"];

/** Routes each scope unlocks. Every route listed here must stay read-only. */
const SCOPE_ROUTES: Record<ApiKeyScope, RegExp[]> = {
  "read:stats": [
    /\/challenges\/[^/]+\/stats\/?$/,
    /\/brands\/[^/]+\/analytics\/?$/,
    /\/users\/me\/referrals\/stats\/?$/,
  ],
};

/** The scopes among `scopes` that this API knows; unknown strings grant nothing. */
export function knownScopes(scopes: readonly string[] | null | undefined): ApiKeyScope[] {
  return (scopes ?? []).filter((scope): scope is ApiKeyScope =>
    (API_KEY_SCOPES as readonly string[]).includes(scope)
  );
}

/** The scope that unlocks `path`, or null when no scope covers it. */
export function requiredScopeFor(path: string): ApiKeyScope | null {
  for (const scope of API_KEY_SCOPES) {
    if (SCOPE_ROUTES[scope].some((route) => route.test(path))) return scope;
  }
  return null;
}

/** True when one of the key's scopes covers the request path. */
export function scopesAllowPath(scopes: readonly string[] | null | undefined, path: string): boolean {
  const required = requiredScopeFor(path);
  return required !== null && knownScopes(scopes).includes(required);
}
