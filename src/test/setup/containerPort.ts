/**
 * Where a test container's Postgres is reachable. The container publishes its
 * port with `-p 127.0.0.1::5432`, so Docker picks a free host port and binds
 * it in one step: no other run can draw the same port between a probe and the
 * bind, and binding loopback keeps the trust-auth server off the network
 */

import { docker } from "./containerOwner";

import type { Docker } from "./containerOwner";

/** The port Postgres listens on inside the container */
export const POSTGRES_CONTAINER_PORT = 5432;

/** The `-p` value that publishes Postgres on a Docker-assigned loopback port */
export const PUBLISH_POSTGRES_ON_LOOPBACK = `127.0.0.1::${POSTGRES_CONTAINER_PORT}`;

/** Whether the container with this ID is running */
export const isContainerRunning = (
  containerId: string,
  run: Docker = docker,
): boolean => {
  const result = run(["inspect", "-f", "{{.State.Running}}", containerId]);

  return result.exitCode === 0 && result.stdout.trim() === "true";
};

/** Throw unless the container with this ID is running */
export const assertContainerRunning = (
  containerId: string,
  run: Docker = docker,
): void => {
  if (!isContainerRunning(containerId, run)) {
    throw new Error(`Test database container ${containerId} is not running`);
  }
};

/**
 * The loopback host port in `docker port <id> 5432/tcp` output (one
 * `host:port` binding per line), or null when there is none
 */
export const parsePublishedPort = (output: string): number | null => {
  for (const line of output.split("\n")) {
    const match = /^127\.0\.0\.1:(\d+)$/.exec(line.trim());
    const port = Number(match?.[1]);

    if (Number.isInteger(port) && port > 0 && port < 65536) return port;
  }

  return null;
};

/**
 * The host port Docker published for this container's Postgres. Read from
 * the container itself, by ID, so a run only ever connects to its own
 * database. Throws when the container is not running or published no port
 */
export const readPublishedPort = (
  containerId: string,
  run: Docker = docker,
): number => {
  assertContainerRunning(containerId, run);

  const port = parsePublishedPort(
    run(["port", containerId, `${POSTGRES_CONTAINER_PORT}/tcp`]).stdout,
  );
  if (port === null) {
    throw new Error(
      `Test database container ${containerId} published no loopback port`,
    );
  }

  return port;
};
