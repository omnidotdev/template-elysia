import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import { createHmac } from "node:crypto";

import { cors } from "@elysiajs/cors";
import { yoga } from "@elysiajs/graphql-yoga";
import { eq } from "drizzle-orm";
import { Elysia, redirect, t } from "elysia";
import { GraphQLError } from "graphql";
import { createSchema } from "graphql-yoga";
import webhooks from "webhooks";

import { dbPool, pgPool } from "lib/db";
import { userTable } from "lib/db/schema";
import errorHandler from "lib/errors/errorHandler";
import { organizationMiddleware } from "lib/middleware";
import { globalRateLimit } from "lib/rateLimit/clientKey";

/**
 * Every route answers an unexpected failure with the same generic message, and
 * logs only the route's pattern and the error's name and code. The query is a
 * real one, made to fail at the database driver
 */

const ORIGIN = "https://app.test";
const PRIVATE_DETAIL = "private detail";

/** Routes that fail, or answer on purpose, in ways of their own */
const probeRoutes = new Elysia({ prefix: "/probe" })
  .get("/users/:id", ({ params }) =>
    dbPool
      .select()
      .from(userTable)
      .where(eq(userTable.identityProviderId, params.id)),
  )
  .get("/upstream", () => {
    // Carries the upstream's status, which is not the caller's
    throw Object.assign(new Error(PRIVATE_DETAIL), { status: 401 });
  })
  .get("/status-set", ({ set }) => {
    set.status = 403;
    throw new Error(PRIVATE_DETAIL);
  })
  .get("/not-an-error", () => {
    throw PRIVATE_DETAIL;
  })
  .get("/refused", ({ status }) => status(409, { error: "Already connected" }))
  .get("/thrown-status", ({ status }) => {
    throw status(418, "Teapot");
  })
  .get("/redirect", () => redirect("/elsewhere"))
  .get("/thrown-redirect", () => {
    throw redirect("/elsewhere");
  })
  .post("/validated", () => "ok", { body: t.Object({ a: t.String() }) });

/** An app with a workspace route, for one caller's session */
const workspaceApp = (session?: object) =>
  new Elysia()
    .use(errorHandler)
    .state("session", session)
    .use(organizationMiddleware)
    .get("/:orgSlug", () => "ok");

// Mounted as server.ts mounts them
const app = new Elysia()
  .use(errorHandler)
  .use(cors({ origin: [ORIGIN], methods: ["GET", "POST"] }))
  .use(globalRateLimit())
  .use(webhooks)
  .use(
    yoga({
      schema: createSchema({
        typeDefs: "type Query { refused: String }",
        resolvers: {
          Query: {
            refused: () => {
              throw new GraphQLError("Not allowed");
            },
          },
        },
      }),
    }),
  )
  .use(probeRoutes);

const send = (
  target: { handle: (request: Request) => Promise<Response> },
  method: string,
  path: string,
  body?: string,
  headers: Record<string, string> = {},
) =>
  target.handle(
    new Request(`http://localhost${path}`, {
      method,
      headers: {
        origin: ORIGIN,
        ...(body !== undefined && { "content-type": "application/json" }),
        ...headers,
      },
      body,
    }),
  );

const GENERIC = JSON.stringify({ error: "An error occurred" });

let consoleError: ReturnType<typeof spyOn>;

beforeEach(() => {
  consoleError = spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  mock.restore();
});

describe("an unexpected error", () => {
  test("a database failure is a generic 500", async () => {
    // Fails at the driver, as a lost connection does
    spyOn(pgPool, "query").mockImplementation((() =>
      Promise.reject(
        Object.assign(new Error("terminating connection"), { code: "57P01" }),
      )) as never);

    const response = await send(app, "GET", "/probe/users/private-id");

    expect({ status: response.status, body: await response.text() }).toEqual({
      status: 500,
      body: GENERIC,
    });
    // Still readable by the app's origin
    expect(response.headers.get("access-control-allow-origin")).toBe(ORIGIN);

    // The whole log: the route's pattern, the error's name and its code
    expect(consoleError.mock.calls).toEqual([
      ["[Error] GET /probe/users/:id: Error (57P01)"],
    ]);
  });

  test.each([
    ["/probe/upstream", "Error"],
    ["/probe/status-set", "Error"],
    ["/probe/not-an-error", "unknown error"],
  ])("%s is a generic 500", async (path, described) => {
    const response = await send(app, "GET", path);

    expect(response.status).toBe(500);
    expect(await response.text()).toBe(GENERIC);
    expect(consoleError.mock.calls).toEqual([
      [`[Error] GET ${path}: ${described}`],
    ]);
  });
});

describe("intended answers are unchanged", () => {
  test.each([
    [409, '{"error":"Already connected"}', "GET", "/probe/refused"],
    [418, "Teapot", "GET", "/probe/thrown-status"],
    [400, "Bad Request", "POST", "/probe/validated", "{"],
    [404, "NOT_FOUND", "GET", "/no-such-route"],
  ] as [number, string, string, string, string?][])(
    "%d %s from %s %s",
    async (status, text, method, path, body) => {
      const response = await send(app, method, path, body);

      expect({ status: response.status, body: await response.text() }).toEqual({
        status,
        body: text,
      });
      expect(consoleError).not.toHaveBeenCalled();
    },
  );

  test.each(["/probe/redirect", "/probe/thrown-redirect"])(
    "%s still redirects",
    async (path) => {
      const response = await send(app, "GET", path);

      expect(response.status).toBe(302);
      expect(response.headers.get("location")).toBe("/elsewhere");
    },
  );

  test("a body that does not match is still a 422 naming the problem", async () => {
    const response = await send(app, "POST", "/probe/validated", "{}");

    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({
      type: "validation",
      on: "body",
    });
  });

  test("a GraphQL error is still answered by GraphQL", async () => {
    const response = await send(
      app,
      "POST",
      "/graphql",
      JSON.stringify({ query: "{ refused }" }),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      data: { refused: null },
      errors: [{ message: "Not allowed" }],
    });
  });

  test("the workspace middleware's refusals keep their status and message", async () => {
    const member = workspaceApp({
      user: { id: "u1" },
      organizations: [{ id: "o1", slug: "mine", name: "Mine", roles: [] }],
    });
    const answer = async (
      target: ReturnType<typeof workspaceApp>,
      path: string,
    ) => {
      const response = await send(target, "GET", path);
      return [response.status, await response.text()];
    };

    expect(await answer(workspaceApp(), "/mine")).toEqual([
      401,
      "Unauthorized - no session",
    ]);
    expect(await answer(member, "/other")).toEqual([
      403,
      "Not a member of this workspace",
    ]);
    expect(await answer(member, "/mine")).toEqual([200, "ok"]);
  });

  // Must match the secrets set in test/setup/testEnv.ts
  test.each([
    ["/webhooks/idp", "x-idp-signature", "test-idp-webhook-secret"],
    ["/webhooks/billing", "x-billing-signature", "test-billing-webhook-secret"],
  ])("%s keeps its statuses", async (path, header, secret) => {
    const deliver = async (body: string, signature: string) =>
      (await send(app, "POST", path, body, { [header]: signature })).status;
    const sign = (body: string) =>
      createHmac("sha256", secret).update(body).digest("hex");

    expect(await deliver("{}", "")).toBe(401);
    expect(await deliver("{}", sign("other"))).toBe(401);
    expect(await deliver("{", sign("{"))).toBe(400);
    expect(await deliver("{}", sign("{}"))).toBe(200);
  });
});
