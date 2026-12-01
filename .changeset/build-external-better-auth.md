---
"@omnidotdev/template-elysia": patch
---

The production build keeps the optional better-auth peer of `@omnidotdev/providers` external, so importing `@omnidotdev/providers/auth` without better-auth installed no longer fails the build
