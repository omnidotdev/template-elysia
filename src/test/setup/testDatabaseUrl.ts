/**
 * This run's test database location, fixed at load time.
 *
 * Imported FIRST in the preload. Its only import is package.json, so under ESM
 * import hoisting it runs before any module that freezes `DATABASE_URL` into a
 * const at import (`env.config`, and the pg pool built from it). Pointing
 * `DATABASE_URL` at this run's container here is what lets the app's own pool
 * reach the test database instead of a default local Postgres
 *
 * Every name is derived from the package name, so services scaffolded from
 * this template never share a container label: a run's orphan cleanup only
 * ever sees its own repo's containers
 */

import packageJson from "../../../package.json";

/** Package name as a Docker-safe slug (e.g. `@omnidotdev/foo-api` to `foo-api`) */
const slug = packageJson.name
  .replace(/^@[^/]+\//, "")
  .toLowerCase()
  .replace(/[^a-z0-9-]+/g, "-");

/**
 * Pick a port nothing is listening on. With `--network host` the container
 * binds it directly on the host, so a free port per run keeps concurrent runs
 * (this repo in another worktree, or other services) isolated
 */
const findFreePort = (): number => {
  const probe = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: { data: () => {} },
  });
  const { port } = probe;

  probe.stop(true);

  return port;
};

/**
 * Label key on this repo's test containers. Its value is the owning test
 * process's pid, and labels beside it (`.host`, `.pidns`, `.boot-id`) say
 * where that pid lives (see containerOwner), so the orphan cleanup removes
 * only containers whose run has verifiably exited, never a concurrent run's
 * live database
 */
export const CONTAINER_LABEL = `${slug}.test-db`;
/**
 * Unique per run: a pid alone repeats across pid namespaces and machines
 * sharing one Docker daemon, so a random suffix keeps one run's name from ever
 * matching another's live database. Removal goes by the container ID that
 * `docker run -d` prints, except when docker run fails, before an ID exists
 */
export const CONTAINER_NAME = `${slug}-test-postgres-${process.pid}-${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
export const POSTGRES_USER = "test";
export const POSTGRES_PASSWORD = "test";
export const POSTGRES_DB = `${slug.replaceAll("-", "_")}_test`;
export const POSTGRES_PORT = String(findFreePort());

export const TEST_DATABASE_URL = `postgresql://${POSTGRES_USER}:${POSTGRES_PASSWORD}@127.0.0.1:${POSTGRES_PORT}/${POSTGRES_DB}`;

// Always override: tests must never reach a database outside their container
process.env.DATABASE_URL = TEST_DATABASE_URL;
