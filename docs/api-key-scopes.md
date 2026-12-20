# Personal API key scopes

Personal API keys (`bb_live_...`, sent as `X-API-Key` or `Authorization: Bearer bb_...`) are
read-only and limited by scope. Mutating methods are rejected with `API_KEY_READ_ONLY`; a GET
route outside the key's scopes is rejected with `403 INSUFFICIENT_SCOPE`.

| Scope | Routes it unlocks |
| --- | --- |
| `read:stats` | `GET /challenges/:id/stats`, `GET /brands/:id/analytics`, `GET /users/me/referrals/stats` |

Keys are created with `read:stats`. A key with no known scope reaches no route. The rules live in
`apps/api/src/middleware/api-key-scopes.ts`; add a route to the scope's list there, and to this
table, to expose it to keys.

The error body includes `requiredScope`: the scope that would unlock the route, or `null` when no
API key scope covers it. On routes where authentication is optional, a key outside the route's
scope is treated as an anonymous request instead of being rejected.
