---
"@omnidotdev/template-elysia": patch
---

The identity and billing webhooks now verify signatures behind the rate limiter and refuse every delivery until their secret is set. The identity webhook also deletes a deleted account's user.
