import { describe, expect, mock, test } from "bun:test";

import { OMNI_CLAIMS_NAMESPACE } from "@omnidotdev/providers";
import {
  ACCESS_TOKEN_ERROR,
  createGetOrganizationClaimsFromCache,
} from "@omnidotdev/providers/graphql";
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from "jose";

import { createAccessTokenResolver, parseAudienceMode } from "./accessToken";

import type { AudienceMode } from "./accessToken";

const ISSUER = "https://identity.test";
const USERINFO = `${ISSUER}/oauth2/userinfo`;
const AUDIENCE = "https://api.example.omni.dev";
const SCOPE = "openid profile email organization";

const keys = await generateKeyPair("RS256");
const jwks = createLocalJWKSet({
  keys: [{ ...(await exportJWK(keys.publicKey)), kid: "k1", alg: "RS256" }],
});
const otherKeys = await generateKeyPair("RS256");

/** Sign a token as Gatekeeper would (or with another key) */
const sign = (
  claims: Record<string, unknown>,
  privateKey: CryptoKey = keys.privateKey,
) =>
  new SignJWT({ sub: "u-1", ...claims })
    .setProtectedHeader({ alg: "RS256", kid: "k1" })
    .setIssuer(ISSUER)
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(privateKey);

/** An access token Gatekeeper minted for a resource */
const accessToken = (aud: string | string[], extra = {}) =>
  sign({ aud, scope: SCOPE, azp: "client-1", ...extra });

/**
 * A resolver with a fake userinfo (counting calls) and a stub for the old
 * check `log` mode falls back to
 */
const setup = ({
  mode = "enforce",
  audiences = [AUDIENCE],
  userinfo = () => Response.json({ sub: "u-1", email: "ada@example.com" }),
}: {
  mode?: AudienceMode;
  audiences?: string[];
  userinfo?: () => Response | Promise<Response>;
} = {}) => {
  const calls = { userinfo: 0, legacy: 0 };
  const warnings: string[] = [];

  const fetch = mock(async (input: string | URL | Request) => {
    expect(String(input)).toBe(USERINFO);
    calls.userinfo += 1;
    return userinfo();
  }) as unknown as typeof globalThis.fetch;

  const resolver = createAccessTokenResolver({
    authBaseUrl: ISSUER,
    audiences,
    mode,
    jwks,
    fetch,
    resolveForeignAudience: async () => {
      calls.legacy += 1;
      return { sub: "u-1", email: "ada@example.com" };
    },
    warn: (message) => warnings.push(message),
  });

  return { resolver, calls, warnings };
};

/** The error code a refused token is thrown with */
const refusal = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (err) {
    return (err as { code?: string }).code;
  }
  throw new Error("expected the token to be refused");
};

describe("parseAudienceMode", () => {
  test("defaults to log and reads either mode", () => {
    expect(parseAudienceMode(undefined)).toBe("log");
    expect(parseAudienceMode("")).toBe("log");
    expect(parseAudienceMode("log")).toBe("log");
    expect(parseAudienceMode("enforce")).toBe("enforce");
  });

  test("refuses anything else rather than guessing", () => {
    expect(() => parseAudienceMode("Enforce")).toThrow("AUTH_AUDIENCE_MODE");
  });
});

describe("createAccessTokenResolver", () => {
  test("accepts a JWT minted for this API, through userinfo", async () => {
    const { resolver, calls } = setup();

    expect(
      await resolver.resolveAccessToken(
        await accessToken([AUDIENCE, USERINFO]),
      ),
    ).toEqual({ sub: "u-1", email: "ada@example.com" });
    expect(calls.userinfo).toBe(1);
  });

  for (const [label, aud] of [
    ["another API's JWT", ["https://api.keystone.omni.dev", USERINFO]],
    ["an MCP server's JWT", ["https://mcp.runa.omni.dev/", USERINFO]],
    ["a userinfo-only JWT", [USERINFO]],
  ] as const) {
    test(`refuses ${label} without calling userinfo`, async () => {
      const { resolver, calls } = setup();

      expect(
        await refusal(resolver.resolveAccessToken(await accessToken([...aud]))),
      ).toBe(ACCESS_TOKEN_ERROR.invalidAudience);
      expect(calls.userinfo + calls.legacy).toBe(0);
    });
  }

  test("refuses an ID token in both modes, without calling userinfo", async () => {
    // an ID token names the OAuth client as its audience and has no scope
    const idToken = await sign({ aud: "client-1", azp: "client-1" });

    for (const mode of ["enforce", "log"] as const) {
      const { resolver, calls, warnings } = setup({ mode });

      expect(await refusal(resolver.resolveAccessToken(idToken))).toBe(
        mode === "enforce"
          ? ACCESS_TOKEN_ERROR.invalidAudience
          : ACCESS_TOKEN_ERROR.notAccessToken,
      );
      expect(calls.userinfo + calls.legacy).toBe(0);
      expect(warnings).toEqual([]);
    }
  });

  test("refuses a JWT with a bad signature in both modes", async () => {
    const forged = await sign(
      { aud: "https://api.keystone.omni.dev", scope: SCOPE },
      otherKeys.privateKey,
    );

    for (const mode of ["enforce", "log"] as const) {
      const { resolver, calls } = setup({ mode });

      expect(await refusal(resolver.resolveAccessToken(forged))).toBe(
        ACCESS_TOKEN_ERROR.invalidToken,
      );
      expect(calls.userinfo + calls.legacy).toBe(0);
    }
  });

  test("with no audience configured, refuses every JWT even in log mode", async () => {
    const { resolver, calls } = setup({ mode: "log", audiences: [] });

    expect(
      await refusal(resolver.resolveAccessToken(await accessToken(AUDIENCE))),
    ).toBe(ACCESS_TOKEN_ERROR.invalidAudience);
    expect(calls.userinfo + calls.legacy).toBe(0);
    expect((await resolver.resolveAccessToken("opaque-ok")).sub).toBe("u-1");
  });

  test("accepts an opaque token through userinfo", async () => {
    const { resolver, calls } = setup();

    expect((await resolver.resolveAccessToken("opaque-ok")).sub).toBe("u-1");
    expect(calls.userinfo).toBe(1);
  });

  test("refuses an opaque token userinfo refuses", async () => {
    const { resolver } = setup({
      userinfo: () =>
        Response.json({ error: "invalid_token" }, { status: 401 }),
    });

    expect(await refusal(resolver.resolveAccessToken("opaque-revoked"))).toBe(
      ACCESS_TOKEN_ERROR.userinfoRejected,
    );
  });

  test("log mode accepts another audience's JWT the old way and warns", async () => {
    const { resolver, calls, warnings } = setup({ mode: "log" });
    const token = await accessToken(
      ["https://api.keystone.omni.dev", USERINFO],
      { azp: "keystone-app" },
    );

    expect((await resolver.resolveAccessToken(token)).sub).toBe("u-1");
    expect(calls.legacy).toBe(1);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(
      `aud=["https://api.keystone.omni.dev","${USERINFO}"]`,
    );
    expect(warnings[0]).toContain('azp="keystone-app"');
    expect(warnings[0]).not.toContain(token);

    // the claims are cached, so a token in use warns once per cache window
    await resolver.resolveAccessToken(token);
    expect(calls.legacy).toBe(1);
    expect(warnings).toHaveLength(1);
  });

  test("enforce mode refuses the same JWT", async () => {
    const { resolver, calls, warnings } = setup({ mode: "enforce" });
    const token = await accessToken(["https://api.keystone.omni.dev"]);

    expect(await refusal(resolver.resolveAccessToken(token))).toBe(
      ACCESS_TOKEN_ERROR.invalidAudience,
    );
    expect(calls.legacy).toBe(0);
    expect(warnings).toEqual([]);
  });

  test("a userinfo outage is reported as one, not as a refusal", async () => {
    const { resolver } = setup({
      userinfo: () => new Response("unavailable", { status: 503 }),
    });

    expect(await refusal(resolver.resolveAccessToken("opaque-outage"))).toBe(
      ACCESS_TOKEN_ERROR.userinfoUnavailable,
    );
  });

  test("caches claims where the organizations plugin reads them", async () => {
    const orgs = [
      {
        id: "org-1",
        name: "Acme",
        slug: "acme",
        type: "team" as const,
        roles: ["owner"],
        teams: [],
      },
    ];
    const { resolver } = setup({
      userinfo: () =>
        Response.json({ sub: "u-1", [OMNI_CLAIMS_NAMESPACE]: orgs }),
    });

    await resolver.resolveAccessToken("opaque-orgs");

    expect(
      createGetOrganizationClaimsFromCache(resolver.queryClient)("opaque-orgs"),
    ).toEqual(orgs);
  });
});
