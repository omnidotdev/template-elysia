---
"@omnidotdev/template-elysia": patch
---

APIs built from the template now accept only EdDSA-signed sign-in tokens, matching Omni's identity service, and refuse opaque tokens in `enforce` mode unless `AUTH_CLIENT_IDS` names their client.
