import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { http, passthrough } from "msw";

import { mswServer } from "test/setup";

/**
 * The server itself, started as it runs, with one failing route added (see
 * failingRoute.ts): its routes sit behind the plugins of `createApp`
 */

const ORIGIN = "https://app.test";

let server: Bun.Subprocess<"ignore", "pipe", "inherit">;
let baseUrl: string;

beforeAll(async () => {
  server = Bun.spawn(
    [
      process.execPath,
      "--preload",
      "./src/test/util/failingRoute.ts",
      "src/server.ts",
    ],
    {
      env: {
        ...process.env,
        NODE_ENV: "test",
        DATABASE_URL: globalThis.__TEST_CONTAINER_CONNECTION_STRING__,
        CORS_ALLOWED_ORIGINS: ORIGIN,
        PORT: "0",
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "inherit",
    },
  );

  let output = "";
  const decoder = new TextDecoder();
  for await (const chunk of server.stdout) {
    output += decoder.decode(chunk, { stream: true });
    const url = /server running at (http\S+)\n/.exec(output)?.[1];
    if (url) {
      baseUrl = url;
      // Real requests, past the suite's network mocks
      mswServer.use(http.all(`${baseUrl}/*`, () => passthrough()));
      return;
    }
  }
  throw new Error("The server did not start");
}, 60_000);

afterAll(async () => {
  mswServer.resetHandlers();
  server.kill();
  await server.exited;
});

const get = (path: string) =>
  fetch(`${baseUrl}${path}`, { headers: { origin: ORIGIN } });

describe("the server", () => {
  test("answers an unexpected error with the generic message", async () => {
    const response = await get("/test/fails");

    expect({ status: response.status, body: await response.text() }).toEqual({
      status: 500,
      body: '{"error":"An error occurred"}',
    });
  });

  test("puts the security headers, CORS and rate limit on its routes", async () => {
    const response = await get("/health");

    expect(response.status).toBe(200);
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    expect(response.headers.get("ratelimit-limit")).toBe("100");
  });
});
