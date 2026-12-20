---
"@omnidotdev/template-elysia": patch
---

The GraphQL API now turns off relation filters with the shared `NoRelationFiltersPlugin` from `@omnidotdev/providers`, and its tests fail if the committed schema exposes any relation filter.
