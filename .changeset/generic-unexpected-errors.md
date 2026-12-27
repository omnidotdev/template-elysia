---
"@omnidotdev/template-elysia": patch
---

Unexpected errors on REST routes now answer with a short generic message. Refuse a request by returning or throwing `status(...)`, which keeps its status and message.
