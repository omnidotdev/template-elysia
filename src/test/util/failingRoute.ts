/**
 * Preloaded into a server under test (`bun --preload`): adds a route that fails
 * to the app the server listens with, behind whatever the server put before it
 */

import { Elysia } from "elysia";

// The adapter is shared by every Elysia instance
const adapter = new Elysia()["~adapter"];
const { listen } = adapter;

adapter.listen = (app) => {
  app.get("/test/fails", () => {
    throw new Error("private detail");
  });

  return listen(app);
};
