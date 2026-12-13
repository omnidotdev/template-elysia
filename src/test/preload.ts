// Load-time test database location, imported first so it wins over ES import
// hoisting (modules that freeze DATABASE_URL at import then see this run's
// container)
import "./setup/testDatabaseUrl";

// Load-time env, imported first so it wins over ES import hoisting
import "./setup/testEnv";

import { afterAll } from "bun:test";

import { createTestDatabase } from "./setup/createTestDatabase";
import { mswServer } from "./setup/mswServer";
import {
  cleanupOrphanedContainers,
  startPostgresContainer,
  stopPostgresContainer,
} from "./setup/startPostgresContainer";
import { CONTAINER_NAME } from "./setup/testDatabaseUrl";

import type { TestDatabase } from "./setup/createTestDatabase";

declare global {
  var __TEST_DATABASE__: TestDatabase;
  var __TEST_CONTAINER_CONNECTION_STRING__: string;
  var __TEST_CLEANUP_IN_PROGRESS__: boolean;
}

/**
 * Cleanup handler for test environment teardown.
 */
const cleanup = async () => {
  if (globalThis.__TEST_CLEANUP_IN_PROGRESS__) return;
  globalThis.__TEST_CLEANUP_IN_PROGRESS__ = true;

  console.log("\n[preload] Cleaning up test environment...");

  mswServer.close();

  if (globalThis.__TEST_DATABASE__) {
    await globalThis.__TEST_DATABASE__.cleanup();
  }

  await stopPostgresContainer();

  console.log("[preload] Test cleanup complete.\n");
};

/**
 * Register cleanup handlers for various exit scenarios, before anything is
 * started so a setup that fails partway still tears down. A preload's
 * `afterAll` runs once after the last test file; `bun test` exits without
 * emitting `beforeExit`, which alone left every run's container running
 */
afterAll(cleanup);
process.on("beforeExit", cleanup);
// Last resort for an exit that skipped the hooks: exit handlers must be
// synchronous, so remove the container directly
process.on("exit", () => {
  if (!globalThis.__TEST_CLEANUP_IN_PROGRESS__)
    Bun.spawnSync({ cmd: ["docker", "rm", "-f", CONTAINER_NAME] });
});
process.on("SIGINT", async () => {
  await cleanup();
  process.exit(130);
});
process.on("SIGTERM", async () => {
  await cleanup();
  process.exit(143);
});

/**
 * Global test preload - runs once before all test files.
 * Starts PostgreSQL container and runs migrations.
 *
 * This uses top-level await to ensure setup completes before any tests run.
 */

// Clean up any orphaned containers from previous test runs
console.log("[preload] Checking for orphaned test containers...");
await cleanupOrphanedContainers();

console.log("[preload] Starting PostgreSQL test container...");

const container = await startPostgresContainer();
const connectionString = container.getConnectionUri();

globalThis.__TEST_CONTAINER_CONNECTION_STRING__ = connectionString;
process.env.DATABASE_URL = connectionString;

console.log("[preload] Running database migrations...");
const testDb = await createTestDatabase(connectionString);
globalThis.__TEST_DATABASE__ = testDb;

console.log("[preload] Starting MSW server...");
mswServer.listen({ onUnhandledRequest: "error" });

console.log("[preload] Test environment ready.\n");
