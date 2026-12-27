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

import { yoga } from "@elysiajs/graphql-yoga";
import createApp from "app";
import { eq } from "drizzle-orm";
import { Elysia, redirect, t } from "elysia";
import { GraphQLError } from "graphql";
import { createSchema } from "graphql-yoga";
import { http, passthrough } from "msw";
import webhooks from "webhooks";

import { corsAllowedOrigins } from "lib/config/env.config";
import { dbPool, pgPool } from "lib/db";
import { userTable } from "lib/db/schema";
import errorHandler from "lib/errors/errorHandler";
import { organizationMiddleware } from "lib/middleware";
import { authz } from "lib/providers";
import { mswServer } from "test/setup";

/**
 * Every route answers an unexpected failure with the same generic message, and
 * logs only the route's pattern and the error's name and code. The query is a
 * real one, made to fail at the database driver
 */

const ORIGIN = corsAllowedOrigins[0] as string;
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
    throw Object.assign(new Error(PRIVATE_DETAIL), {
      status: 401,
      type: "api_error",
      code: PRIVATE_DETAIL,
      statusCode: 401,
      requestId: "req_1",
    });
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
  .post("/validated", () => "ok", { body: t.Object({ a: t.String() }) })
  .post("/image", () => "ok", {
    body: t.Object({ file: t.File({ type: "image/png" }) }),
  });

/** An app with a workspace route, for one caller's session */
const workspaceApp = (session?: object) =>
  new Elysia()
    .use(errorHandler)
    .state("session", session)
    .use(organizationMiddleware)
    .get("/:orgSlug", () => "ok");

// On the app the server mounts its routes on
const app = createApp()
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
  body?: string | FormData,
  headers: Record<string, string> = {},
) =>
  target.handle(
    new Request(`http://localhost${path}`, {
      method,
      headers: {
        origin: ORIGIN,
        ...(typeof body === "string" && {
          "content-type": "application/json",
        }),
        ...headers,
      },
      body,
    }),
  );

const GENERIC = JSON.stringify({ error: "An error occurred" });

let consoleError: ReturnType<typeof spyOn>;

/** The one log line's first line, its frames checked to be frames only */
const loggedSummary = () => {
  expect(consoleError).toHaveBeenCalledTimes(1);
  const [summary, ...frames] = String(consoleError.mock.calls[0]?.[0]).split(
    "\n",
  );
  for (const frame of frames) expect(frame).toMatch(/^\s+at \S/);

  return { summary, framed: frames.length > 0 };
};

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

    // The route's pattern and the error's name and code, never its message
    expect(loggedSummary()).toEqual({
      summary: "[Error] GET /probe/users/:id: Error (cause=57P01)",
      framed: true,
    });
  });

  test.each([
    [
      "/probe/upstream",
      "Error (type=api_error, statusCode=401, requestId=req_1)",
      true,
    ],
    ["/probe/status-set", "Error", true],
    ["/probe/not-an-error", "unknown error", false],
  ])("%s is a generic 500", async (path, described, framed) => {
    const response = await send(app, "GET", path);

    expect(response.status).toBe(500);
    expect(await response.text()).toBe(GENERIC);
    expect(loggedSummary()).toEqual({
      summary: `[Error] GET ${path}: ${described}`,
      framed,
    });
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

  test("a file whose content is not its type is still a 422", async () => {
    const form = new FormData();
    form.append("file", new File(["text"], "a.png", { type: "image/png" }));

    const response = await send(app, "POST", "/probe/image", form);

    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({
      type: "validation",
      on: "body",
    });
    expect(consoleError).not.toHaveBeenCalled();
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
    const check = spyOn(authz as NonNullable<typeof authz>, "checkPermission");
    check.mockResolvedValue(true);
    expect(await answer(member, "/mine")).toEqual([200, "ok"]);
    check.mockResolvedValue(false);
    expect(await answer(member, "/mine")).toEqual([
      403,
      "Access denied to workspace",
    ]);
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

/**
 * The error handler answers before the limiter's own error hook, so it gives a
 * failed request's slot back itself (see refundingRateLimit.test.ts)
 */
test("a failed request uses no rate limit slot, on a listening server", async () => {
  const server = createApp()
    .use(probeRoutes)
    .get("/fine", () => "ok")
    .listen(0);
  // Real requests, past the suite's network mocks
  mswServer.use(http.all(`${server.server?.url}*`, () => passthrough()));

  try {
    const remaining = async (path: string) => {
      const response = await fetch(new URL(path, server.server?.url));
      await response.text();
      return Number(response.headers.get("ratelimit-remaining"));
    };

    const before = await remaining("/fine");
    for (let i = 0; i < 3; i++) await remaining("/probe/upstream");

    expect(await remaining("/fine")).toBe(before - 1);
  } finally {
    await server.stop(true);
    mswServer.resetHandlers();
  }
});
