import { afterEach, describe, expect, test } from "bun:test";

import { AUTH_BASE_URL } from "lib/config/env.config";
import { HttpResponse, http } from "msw";
import {
  generateTestToken,
  mswServer,
  TEST_TOKEN,
  TEST_USER,
} from "test/setup/mswServer";
import { makeYogaServer } from "test/util/server";

afterEach(() => {
  mswServer.resetHandlers();
});

describe("GraphQL auth via useAuth", () => {
  test("throws error if user is not authenticated", async () => {
    const yoga = makeYogaServer();

    const query = /* GraphQL */ `
      {
        users {
          nodes {
            id
          }
        }
      }
    `;

    const res = await yoga.fetch("http://test/graphql", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query }),
    });

    expect(res.status).toBe(401);

    const json = await res.json();

    expect(json.errors).toBeDefined();
    expect(json.errors[0].message).toBe("Unauthorized field or type");
  });

  test("inserts or updates user on first authenticated request", async () => {
    const yoga = makeYogaServer({
      headers: { authorization: `Bearer ${TEST_TOKEN}` },
    });

    const query = /* GraphQL */ `
      {
        users {
          nodes {
            id
          }
        }
      }
    `;

    const res = await yoga.fetch("http://test/graphql", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query }),
    });

    const json = await res.json();

    expect(json.errors).toBeUndefined();
  });

  describe("access token audience (AUTH_AUDIENCE_MODE=enforce in tests)", () => {
    /** Count userinfo calls, answering for the test user */
    const countUserinfo = () => {
      const calls = { userinfo: 0 };
      mswServer.use(
        http.get(`${AUTH_BASE_URL}/oauth2/userinfo`, () => {
          calls.userinfo++;
          return HttpResponse.json({
            sub: TEST_USER.id,
            email: TEST_USER.email,
            name: TEST_USER.name,
          });
        }),
      );
      return calls;
    };

    const request = (token: string) =>
      makeYogaServer({
        headers: { authorization: `Bearer ${token}` },
      }).fetch("http://test/graphql", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ query: "{ users { nodes { id } } }" }),
      });

    test("refuses another API's token without calling userinfo", async () => {
      const calls = countUserinfo();
      const token = await generateTestToken({
        sub: TEST_USER.id,
        aud: ["https://api.keystone.omni.dev", `${AUTH_BASE_URL}/oauth2/userinfo`],
        jti: crypto.randomUUID(),
      });

      expect((await request(token)).status).toBe(401);
      expect(calls.userinfo).toBe(0);
    });

    test("refuses an ID token without calling userinfo", async () => {
      const calls = countUserinfo();
      const idToken = await generateTestToken({
        sub: TEST_USER.id,
        aud: "client-1",
        scope: undefined,
        jti: crypto.randomUUID(),
      });

      expect((await request(idToken)).status).toBe(401);
      expect(calls.userinfo).toBe(0);
    });

    test("accepts this API's token and an opaque one through userinfo", async () => {
      const calls = countUserinfo();
      const own = await generateTestToken({
        sub: TEST_USER.id,
        jti: crypto.randomUUID(),
      });

      expect((await request(own)).status).toBe(200);
      expect((await request(`opaque-${crypto.randomUUID()}`)).status).toBe(200);
      expect(calls.userinfo).toBe(2);
    });
  });
});
