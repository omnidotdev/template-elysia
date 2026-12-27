import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";

import { createAccessTokenVerifier } from "@omnidotdev/providers/graphql";
import { deletedIdentityHash } from "@omnidotdev/providers/deleted-identity";
import { createSchema, createYoga } from "graphql-yoga";

import { deletedIdentityTable } from "lib/db/schema";
import createAuthenticationPlugin from "lib/graphql/plugins/authentication.plugin";

import type { GraphQLSchema } from "graphql";
import type { Plugin } from "graphql-yoga";

/**
 * Only a refused token or a deleted account reads as signed out. When the
 * token or its user cannot be looked up, the request fails as unavailable
 * instead, so the app keeps the session
 */

const SECRET = "private-detail";

const SIGNED_OUT = { status: 401, signedIn: undefined };

const OUTAGE = {
  status: 503,
  signedIn: undefined,
  code: "SERVICE_UNAVAILABLE",
  message: "We couldn't confirm your session. Try again in a moment.",
};

const schema: GraphQLSchema = createSchema({
  typeDefs: "type Query { signedIn: Boolean }",
  resolvers: {
    Query: {
      signedIn: (_: unknown, __: unknown, context: { observer: unknown }) =>
        !!context.observer,
    },
  },
});

/** Send a request, with userinfo answering `userinfo` for its token */
const ask = async (
  userinfo: () => Promise<Response>,
  headers: Record<string, string> = {
    authorization: `Bearer ${crypto.randomUUID()}`,
  },
) => {
  const verifier = createAccessTokenVerifier({
    authBaseUrl: "https://identity.test",
    mode: "log",
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    fetch: userinfo as unknown as typeof fetch,
  });
  const { db } = globalThis.__TEST_DATABASE__;
  const yoga = createYoga({
    schema,
    logging: false,
    plugins: [
      createAuthenticationPlugin(verifier) as Plugin,
    ],
    context: ({ request }) => ({ request, db }),
  });
  const response = await yoga.fetch("http://localhost/graphql", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ query: "{ signedIn }" }),
  });
  const { data, errors } = (await response.json()) as {
    data?: { signedIn: boolean } | null;
    errors?: { message: string; extensions?: { code?: string } }[];
  };

  return {
    status: response.status,
    signedIn: data?.signedIn,
    code: errors?.[0]?.extensions?.code,
    message: errors?.[0]?.message,
  };
};

const signedInAs = (sub: string) => async () => Response.json({ sub });
const answering = (status: number) => async () =>
  new Response(null, { status });

let logged: string[];
let restore: (() => void)[];

beforeEach(() => {
  logged = [];
  restore = (["error", "warn"] as const).map((level) => {
    const spy = spyOn(console, level).mockImplementation((...args) => {
      logged.push(args.map(String).join(" "));
    });
    return () => spy.mockRestore();
  });
});

afterEach(() => {
  for (const undo of restore) undo();
});

describe("a session", () => {
  test("signs in a verified token", async () => {
    const result = await ask(signedInAs(crypto.randomUUID()));

    expect(result).toMatchObject({ status: 200, signedIn: true });
  });

  test("reads no token, a refused token and a deleted account as signed out", async () => {
    const deleted = crypto.randomUUID();
    await globalThis.__TEST_DATABASE__.db
      .insert(deletedIdentityTable)
      .values({ identityHash: deletedIdentityHash(deleted) });

    // without a token nothing is looked up, so an outage changes nothing
    expect(await ask(answering(503), {})).toMatchObject(SIGNED_OUT);
    expect(await ask(answering(401))).toMatchObject(SIGNED_OUT);
    expect(await ask(answering(403))).toMatchObject(SIGNED_OUT);
    expect(await ask(signedInAs(deleted))).toMatchObject(SIGNED_OUT);
  });

  test("fails as unavailable when the identity provider cannot answer", async () => {
    const offline = async () => {
      throw new TypeError(SECRET);
    };

    expect(await ask(answering(503))).toEqual(OUTAGE);
    expect(await ask(answering(429))).toEqual(OUTAGE);
    expect(await ask(offline)).toEqual(OUTAGE);
    expect(logged.join("\n")).not.toContain(SECRET);
  });

  test("fails as unavailable when the user lookup fails", async () => {
    const lookup = spyOn(
      globalThis.__TEST_DATABASE__.db,
      "select",
    ).mockImplementation(() => {
      throw new Error(SECRET);
    });

    try {
      expect(await ask(signedInAs(crypto.randomUUID()))).toEqual(OUTAGE);
    } finally {
      lookup.mockRestore();
    }
    expect(logged.join("\n")).toContain("[Auth]");
    expect(logged.join("\n")).not.toContain(SECRET);
  });
});
