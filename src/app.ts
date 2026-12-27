import { cors } from "@elysiajs/cors";
import { Elysia } from "elysia";

import { corsAllowedOrigins, isDevEnv } from "lib/config/env.config";
import errorHandler from "lib/errors/errorHandler";
import { globalRateLimit } from "lib/rateLimit/clientKey";

/**
 * The Elysia app every route is mounted on (see server.ts), with the plugins
 * that sit in front of them. Apart from the server so tests can mount a route
 * of their own behind the real ones
 */
const createApp = () =>
  new Elysia({
    ...(isDevEnv && {
      serve: {
        // https://elysiajs.com/patterns/configuration#serve-tls
        // https://bun.sh/guides/http/tls
        // NB: Elysia (and Bun) trust the well-known CA list curated by Mozilla (https://wiki.mozilla.org/CA/Included_Certificates), but they can be customized here if needed (`tls.ca` option)
        tls: {
          certFile: "cert.pem",
          keyFile: "key.pem",
        },
      },
    }),
  })
    // generic answer to unexpected errors, ahead of the rate limiter and routes
    .use(errorHandler)
    // security headers
    .onAfterHandle(({ set }) => {
      set.headers["X-Content-Type-Options"] = "nosniff";
      set.headers["X-Frame-Options"] = "DENY";
      set.headers["X-XSS-Protection"] = "1; mode=block";
      set.headers["Referrer-Policy"] = "strict-origin-when-cross-origin";
    })
    .use(
      cors({
        origin: corsAllowedOrigins,
        methods: ["GET", "POST"],
      }),
    )
    // rate limiting
    .use(globalRateLimit());

export default createApp;
