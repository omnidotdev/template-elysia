import { describe, expect, test } from "bun:test";

import { Elysia } from "elysia";

import { globalRateLimit, rateLimitKey } from "./clientKey";

const request = (headers: Record<string, string> = {}) =>
  new Request("http://localhost/graphql", { headers });

const server = (address: string | null) => ({
  requestIP: () => (address ? { address } : null),
});

/** Entries after the client's: none, the edge writes the client address alone */
const PROXY_TAIL: string[] = [];

/** The forwarded header the proxies in front of the API would send */
const forwardedFor = (client: string, leading: string[] = []) =>
  [...leading, client, ...PROXY_TAIL].join(", ");

describe("rateLimitKey", () => {
  test("keys on the client address from the proxy's x-forwarded-for, not the ingress", () => {
    expect(
      rateLimitKey(
        request({ "x-forwarded-for": forwardedFor("203.0.113.7") }),
        server("10.0.0.12"),
      ),
    ).toBe("ip:203.0.113.7");
  });

  test("reads only the entry at the configured hop count, never x-real-ip or cf-connecting-ip", () => {
    expect(
      rateLimitKey(
        request({
          "x-forwarded-for": forwardedFor("203.0.113.7", [
            "198.51.100.1",
            "198.51.100.2",
          ]),
          "x-real-ip": "198.51.100.3",
          "cf-connecting-ip": "198.51.100.4",
        }),
        server("10.0.0.12"),
      ),
    ).toBe("ip:203.0.113.7");
  });

  test("gives separate clients separate keys", () => {
    const first = rateLimitKey(
      request({ "x-forwarded-for": forwardedFor("203.0.113.7") }),
      server("10.0.0.12"),
    );
    const second = rateLimitKey(
      request({ "x-forwarded-for": forwardedFor("203.0.113.8") }),
      server("10.0.0.12"),
    );

    expect(first).not.toBe(second);
  });

  test("falls back to the socket address for in-cluster calls, then a shared key", () => {
    expect(rateLimitKey(request(), server("10.0.4.21"))).toBe("ip:10.0.4.21");
    expect(rateLimitKey(request(), null)).toBe("ip:unknown");
  });
});

describe("globalRateLimit", () => {
  const app = new Elysia().use(globalRateLimit()).get("/", () => "ok");

  const status = async (headers: Record<string, string>) =>
    (await app.handle(new Request("http://localhost/", { headers }))).status;

  test("gives each client its own budget, keyed on the configured entry", async () => {
    const client = { "x-forwarded-for": forwardedFor("192.0.2.50") };

    let allowed = 0;
    while ((await status(client)) === 200 && allowed < 1_000) allowed++;

    expect(allowed).toBeGreaterThan(0);
    expect(allowed).toBeLessThan(1_000);

    // the same client, with other leading entries and headers, is still limited
    expect(
      await status({
        "x-forwarded-for": forwardedFor("192.0.2.50", ["198.51.100.9"]),
        "x-real-ip": "198.51.100.10",
      }),
    ).toBe(429);

    // another client behind the same ingress keeps its own budget
    expect(
      await status({ "x-forwarded-for": forwardedFor("192.0.2.51") }),
    ).toBe(200);
  });
});
