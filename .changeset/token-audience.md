---
"@omnidotdev/template-elysia": patch
---

APIs built from the template now record requests made with sign-in tokens issued for other apps, and refuse them once `AUTH_AUDIENCE_MODE` is `enforce`. `AUTH_AUDIENCE` is now required.
