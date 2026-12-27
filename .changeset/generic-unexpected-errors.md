---
"@omnidotdev/template-elysia": patch
---

Unexpected errors on any route now answer with a short generic message. Refuse a request by returning or throwing `status(...)`, which keeps its status and message.
