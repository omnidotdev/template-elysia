// TODO: Switch back to testcontainers once Bun compatibility is confirmed
// @see https://github.com/testcontainers/testcontainers-node/issues/807
// The issue is marked resolved but still hangs with Bun as of testcontainers v11.11.0

import {
  OWNER_LABEL_SUFFIXES,
  currentOwner,
  isOrphanedContainer,
  ownerLabels,
} from "./containerOwner";
import {
  CONTAINER_LABEL,
  CONTAINER_NAME,
  POSTGRES_DB,
  POSTGRES_PASSWORD,
  POSTGRES_PORT,
  POSTGRES_USER,
  TEST_DATABASE_URL,
} from "./testDatabaseUrl";

const POSTGRES_IMAGE = "postgres:16-alpine";

interface PostgresContainer {
  getConnectionUri: () => string;
  stop: () => Promise<void>;
}

let container: PostgresContainer | null = null;

/**
 * Wait for PostgreSQL to be ready to accept connections.
 * Uses pg_isready first, then verifies with an actual query. Both go over TCP:
 * the image's entrypoint first runs a socket-only server to initialize the
 * database, then restarts it, so a socket check can pass before the server
 * the tests connect to is up
 */
const waitForPostgres = async (
  containerName: string,
  // initdb alone can take tens of seconds on a loaded machine (several suites
  // starting containers at once), so allow well beyond a quiet start
  timeoutMs = 120_000,
): Promise<void> => {
  const startTime = Date.now();

  // Wait for pg_isready
  while (Date.now() - startTime < timeoutMs) {
    const result = Bun.spawnSync({
      cmd: [
        "docker",
        "exec",
        containerName,
        "pg_isready",
        "-h",
        "127.0.0.1",
        "-U",
        POSTGRES_USER,
        "-d",
        POSTGRES_DB,
        "-p",
        POSTGRES_PORT,
      ],
    });

    if (result.exitCode === 0) {
      break;
    }

    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  // Verify with actual query to ensure database is ready
  while (Date.now() - startTime < timeoutMs) {
    const result = Bun.spawnSync({
      cmd: [
        "docker",
        "exec",
        containerName,
        "psql",
        "-h",
        "127.0.0.1",
        "-U",
        POSTGRES_USER,
        "-d",
        POSTGRES_DB,
        "-p",
        POSTGRES_PORT,
        "-c",
        "SELECT 1",
      ],
    });

    if (result.exitCode === 0) {
      return;
    }

    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  throw new Error(`PostgreSQL not ready after ${timeoutMs}ms`);
};

/** Whether a process with this pid is still running */
const isProcessAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);

    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to another user
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

/**
 * Clean up this repo's test containers left behind by runs that have exited.
 * Only containers that have exited or died, and running ones whose owner is
 * verifiably gone (started on this host, in this pid namespace, since this
 * boot, by a pid no longer running), are removed, so concurrent runs keep
 * their databases even when they share the Docker daemon from another machine
 * or pid namespace (see containerOwner)
 */
export const cleanupOrphanedContainers = async (): Promise<void> => {
  try {
    const result = Bun.spawnSync({
      cmd: [
        "docker",
        "ps",
        "-a",
        "--filter",
        `label=${CONTAINER_LABEL}`,
        "--format",
        [
          "{{.ID}}",
          "{{.State}}",
          `{{.Label "${CONTAINER_LABEL}"}}`,
          ...Object.values(OWNER_LABEL_SUFFIXES).map(
            (suffix) => `{{.Label "${CONTAINER_LABEL}.${suffix}"}}`,
          ),
        ].join("\t"),
      ],
    });

    const self = currentOwner();
    const orphanIds = result.stdout
      .toString()
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [
          id = "",
          state = "",
          pid = "",
          host = "",
          pidNamespace = "",
          bootId = "",
        ] = line.split("\t");
        return { id, state, pid, host, pidNamespace, bootId };
      })
      .filter(
        (container) =>
          container.id && isOrphanedContainer(container, self, isProcessAlive),
      )
      .map((container) => container.id);

    if (orphanIds.length > 0) {
      console.log(
        `[preload] Removing ${orphanIds.length} orphaned container(s)...`,
      );
      Bun.spawnSync({
        cmd: ["docker", "rm", "-f", ...orphanIds],
      });
    }
  } catch {
    // Ignore errors - cleanup is best-effort
  }
};

/**
 * Start a PostgreSQL container for testing using Docker directly.
 * Uses host networking to avoid Docker port mapping issues.
 */
export const startPostgresContainer = async (): Promise<PostgresContainer> => {
  // Start the container with host networking
  const startResult = Bun.spawnSync({
    cmd: [
      "docker",
      "run",
      "-d",
      "--name",
      CONTAINER_NAME,
      ...Object.entries(ownerLabels(CONTAINER_LABEL, currentOwner())).flatMap(
        ([key, value]) => ["--label", `${key}=${value}`],
      ),
      "--network",
      "host",
      "-e",
      `POSTGRES_USER=${POSTGRES_USER}`,
      "-e",
      `POSTGRES_PASSWORD=${POSTGRES_PASSWORD}`,
      "-e",
      `POSTGRES_DB=${POSTGRES_DB}`,
      "-e",
      "POSTGRES_HOST_AUTH_METHOD=trust",
      "-e",
      `PGPORT=${POSTGRES_PORT}`,
      POSTGRES_IMAGE,
      "-c",
      `port=${POSTGRES_PORT}`,
    ],
  });

  if (startResult.exitCode !== 0) {
    // A failed `docker run -d` can still leave the container behind (stuck in
    // `created`, which the orphan cleanup never removes). The name is unique
    // to this run, so removing by it is safe
    Bun.spawnSync({ cmd: ["docker", "rm", "-f", CONTAINER_NAME] });
    throw new Error(
      `Failed to start PostgreSQL container: ${startResult.stderr.toString()}`,
    );
  }

  // The ID `docker run -d` printed names exactly this run's container, so
  // teardown never touches another run's database
  const containerId = startResult.stdout.toString().trim();
  if (!/^[0-9a-f]{12,64}$/.test(containerId)) {
    // The name is unique to this run, so removing by it is safe here
    Bun.spawnSync({ cmd: ["docker", "rm", "-f", CONTAINER_NAME] });
    throw new Error(
      `Unexpected container ID from docker run: ${JSON.stringify(containerId)}`,
    );
  }

  // Reaper: remove the container once this process exits, however it exits.
  // `bun test` emits no `exit` event, and a hook that times out or a killed
  // run skips the preload's teardown. Limits: Ctrl-C kills the whole process
  // group, the reaper included, and a pid reused within its ~1s poll keeps it
  // waiting on the new process
  Bun.spawn({
    cmd: [
      "sh",
      "-c",
      `while kill -0 ${process.pid} 2>/dev/null; do sleep 1; done; docker rm -f ${containerId} >/dev/null 2>&1`,
    ],
    stdio: ["ignore", "ignore", "ignore"],
  }).unref();

  const connectionUri = TEST_DATABASE_URL;

  // Tracked before the wait, so a start that never becomes ready is still
  // torn down
  container = {
    getConnectionUri: () => connectionUri,
    stop: async () => {
      Bun.spawnSync({ cmd: ["docker", "rm", "-f", containerId] });
    },
  };

  // Wait for PostgreSQL to be ready
  await waitForPostgres(containerId);

  return container;
};

/**
 * Get the running container instance.
 */
export const getContainer = (): PostgresContainer | null => container;

/**
 * Stop the PostgreSQL container.
 */
export const stopPostgresContainer = async (): Promise<void> => {
  if (container) {
    await container.stop();
    container = null;
  }
};
