---
"@omnidotdev/template-elysia": patch
---

Security: the GraphQL API now requires a signed-in caller for every request, with no setting to turn that off (`PROTECT_ROUTES` is gone). Callers only read and change their own data: their own user record and posts, and workspaces in organizations they belong to. Creating, renaming, or deleting a workspace needs an owner or admin role, posts are always created as the caller, and an update can no longer move a row to another organization or author. User records are created at sign-in and can no longer be created, changed, or deleted through the API. Warden is now optional (`AUTHZ_API_URL`), checks org writes when configured, and only enforces its denials with `WARDEN_ENFORCE=true`. The committed GraphQL schema is regenerated from this template's own tables, replacing a stale schema from another product, and tests no longer leave their database container running
