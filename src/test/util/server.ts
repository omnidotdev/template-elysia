import { useParserCache } from "@envelop/parser-cache";
import { useValidationCache } from "@envelop/validation-cache";
import { Elysia } from "elysia";
import { schema } from "generated/graphql/schema.executable";
import { useGrafast } from "grafast/envelop";
import { createYoga } from "graphql-yoga";
import { createWithPgClient } from "postgraphile/adaptors/pg";

import createAuthenticationPlugin from "lib/graphql/plugins/authentication.plugin";
import organizationsPlugin from "lib/graphql/plugins/organizations.plugin";

import type { AccessTokenVerifier } from "@omnidotdev/providers/graphql";

export const makeElysiaApp = () => {
  const app = new Elysia();

  app.get("/health", () => ({ ok: true }));

  return {
    handle: (input: Request | URL | string, init?: RequestInit) =>
      app.handle(toRequest(input, init)),
  };
};

const toRequest = (input: Request | URL | string, init?: RequestInit) =>
  input instanceof Request
    ? input
    : new Request(typeof input === "string" ? input : input.toString(), init);

export const makeYogaServer = (opts?: {
  headers?: Record<string, string>;
  /** Access token verifier override, e.g. one in `log` mode */
  verifier?: AccessTokenVerifier;
}) => {
  const { pool, db } = globalThis.__TEST_DATABASE__;
  const withPgClient = createWithPgClient({ pool });

  const yoga = createYoga({
    schema,
    // The production chain minus armor, tracing, and introspection
    plugins: [
      createAuthenticationPlugin(opts?.verifier),
      organizationsPlugin,
      useParserCache(),
      useValidationCache(),
      useGrafast(),
    ],
    context: async ({ request }) => ({
      request,
      db,
      withPgClient,
      pgSettings: null,
      pgSubscriber: null,
    }),
  });

  return {
    fetch: (input: Request | URL | string, init?: RequestInit) => {
      const req = toRequest(input, init);

      if (opts?.headers) {
        const merged = new Headers(req.headers);
        for (const [k, v] of Object.entries(opts.headers)) merged.set(k, v);
        return yoga.fetch(new Request(req, { headers: merged }));
      }

      return yoga.fetch(req);
    },
  };
};
