/**
 * This run's test database, started and located at load time.
 *
 * Imported FIRST in the preload. Its imports are package.json and modules that
 * import only Node builtins, so under ESM import hoisting it runs before any
 * module that freezes `DATABASE_URL` into a const at import (`env.config`, and
 * the pg pool built from it). Pointing `DATABASE_URL` at this run's container
 * here is what lets the app's own pool reach the test database instead of a
 * default local Postgres. The container starts here, synchronously, because
 * that URL needs the host port Docker assigns to it (see containerPort)
 *
 * Every name is derived from the package name, so services scaffolded from
 * this template never share a container label: a run's orphan cleanup only
 * ever sees its own repo's containers
 */

import packageJson from "../../../package.json";
import {
  DOCKER_TIMEOUT_MS,
  currentOwner,
  describeDockerFailure,
  ownerLabels,
  startReaper,
} from "./containerOwner";
import {
  PUBLISH_POSTGRES_ON_LOOPBACK,
  readPublishedPort,
} from "./containerPort";

/** Package name as a Docker-safe slug (e.g. `@omnidotdev/foo-api` to `foo-api`) */
const slug = packageJson.name
  .replace(/^@[^/]+\//, "")
  .toLowerCase()
  .replace(/[^a-z0-9-]+/g, "-");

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
const POSTGRES_IMAGE = "postgres:16-alpine";

/**
 * How long `docker run` may take. Longer than other docker commands, since
 * the first run on a machine pulls the image
 */
const DOCKER_RUN_TIMEOUT_MS = 300_000;

/** Remove a container by ID or by this run's unique name, bounded */
const removeContainer = (idOrName: string): void => {
  Bun.spawnSync({
    cmd: ["docker", "rm", "-f", idOrName],
    timeout: DOCKER_TIMEOUT_MS,
  });
};

/**
 * Start this run's container, publishing Postgres on a loopback port Docker
 * picks, and return its ID. A detached reaper removes it once this process
 * exits, however it exits (see startReaper)
 */
const startContainer = (): string => {
  const result = Bun.spawnSync({
    cmd: [
      "docker",
      "run",
      "-d",
      "--name",
      CONTAINER_NAME,
      ...Object.entries(ownerLabels(CONTAINER_LABEL, currentOwner())).flatMap(
        ([key, value]) => ["--label", `${key}=${value}`],
      ),
      "-p",
      PUBLISH_POSTGRES_ON_LOOPBACK,
      "-e",
      `POSTGRES_USER=${POSTGRES_USER}`,
      "-e",
      `POSTGRES_PASSWORD=${POSTGRES_PASSWORD}`,
      "-e",
      `POSTGRES_DB=${POSTGRES_DB}`,
      "-e",
      "POSTGRES_HOST_AUTH_METHOD=trust",
      POSTGRES_IMAGE,
    ],
    timeout: DOCKER_RUN_TIMEOUT_MS,
  });

  // The ID `docker run -d` printed names exactly this run's container, so
  // teardown never touches another run's database
  const containerId = result.stdout.toString().trim();
  if (result.exitCode !== 0 || !/^[0-9a-f]{64}$/.test(containerId)) {
    // A failed or timed-out `docker run -d` can still leave the container
    // behind (stuck in `created`, which the orphan cleanup only removes once
    // it expires). The name is unique to this run, so removing by it is safe
    removeContainer(CONTAINER_NAME);
    throw new Error(
      `Failed to start PostgreSQL container: docker run ${describeDockerFailure(result, DOCKER_RUN_TIMEOUT_MS)}`,
    );
  }

  startReaper(containerId);

  return containerId;
};

/** This run's container, the only one this run ever stops or connects to */
export const CONTAINER_ID = startContainer();

/** The loopback port Docker published for this run's container */
export const POSTGRES_PORT = String(
  (() => {
    try {
      return readPublishedPort(CONTAINER_ID);
    } catch (error) {
      removeContainer(CONTAINER_ID);
      throw error;
    }
  })(),
);

export const TEST_DATABASE_URL = `postgresql://${POSTGRES_USER}:${POSTGRES_PASSWORD}@127.0.0.1:${POSTGRES_PORT}/${POSTGRES_DB}`;

// Always override: tests must never reach a database outside their container
process.env.DATABASE_URL = TEST_DATABASE_URL;
