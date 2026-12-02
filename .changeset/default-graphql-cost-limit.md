---
"@omnidotdev/template-elysia": patch
---

Services built from the template now refuse expensive GraphQL queries even when no cost limit is configured: the API falls back to a default limit instead of accepting every query. Fragments are priced and depth-measured like the same fields inlined, and parallel test runs no longer remove each other's test databases.
