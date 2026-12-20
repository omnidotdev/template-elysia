import { readFileSync, readlinkSync } from "node:fs";
import { hostname } from "node:os";

/**
 * Who started a test container: the test process's pid, and where that pid
 * means something. A pid only identifies a process on its own host, in its own
 * pid namespace, since that host's last boot: another machine sharing the
 * Docker daemon, a sandboxed run in its own pid namespace, or a run from
 * before a reboot would look dead from here
 */
export interface ContainerOwner {
  pid: number;
  host: string;
  /** The pid namespace (`pid:[4026531836]`), or null where it is unknown */
  pidNamespace: string | null;
  /** The kernel's boot id, or null where it is unknown */
  bootId: string | null;
}

/** A test container as `docker ps -a` lists it, with its owner labels */
export interface ListedContainer {
  id: string;
  /** Docker state: `running`, `exited`, `created`, `dead`, ... */
  state: string;
  /** Owner label values, empty when unset (older runs set only the pid) */
  pid: string;
  host: string;
  pidNamespace: string;
  bootId: string;
  /** Unix seconds after which any run may remove it, empty when unset */
  expiresAt: string;
}

/** Label key suffixes for where the owner pid lives, beside the pid label */
export const OWNER_LABEL_SUFFIXES = {
  host: "host",
  pidNamespace: "pidns",
  bootId: "boot-id",
} as const;

/** Label key suffix for when any run may remove the container */
export const EXPIRES_AT_LABEL_SUFFIX = "expires-at";

/**
 * How long a test container lives before any run's sweep may remove it,
 * whoever owns it. Far beyond any suite, it backs up the owner checks for a
 * container whose owner can never be verified as gone: a run whose reaper died
 * with its pid namespace or process group, or one on a host without /proc
 */
export const TEST_CONTAINER_TTL_SECONDS = 6 * 60 * 60;

/** Runs a docker command, returning its exit code and stdout */
export type Docker = (args: string[]) => { exitCode: number; stdout: string };

export const docker: Docker = (args) => {
  const result = Bun.spawnSync({ cmd: ["docker", ...args] });

  return { exitCode: result.exitCode, stdout: result.stdout.toString() };
};

/** The current time in Unix seconds */
export const nowInSeconds = (): number => Math.floor(Date.now() / 1000);

/** Whether a process with this pid is still running */
export const isProcessAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);

    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to another user
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

const readOrNull = (read: () => string): string | null => {
  try {
    return read().trim() || null;
  } catch {
    return null;
  }
};

/** This test process as a container owner */
export const currentOwner = (): ContainerOwner => ({
  pid: process.pid,
  host: hostname(),
  pidNamespace: readOrNull(() => readlinkSync("/proc/self/ns/pid")),
  bootId: readOrNull(() =>
    readFileSync("/proc/sys/kernel/random/boot_id", "utf8"),
  ),
});

/**
 * The labels naming an owner, and when the container expires. The pid stays
 * the bare value of `labelKey`, so checkouts that predate the other labels
 * still read it
 */
export const ownerLabels = (
  labelKey: string,
  owner: ContainerOwner,
  startedAt: number = nowInSeconds(),
): Record<string, string> => ({
  [labelKey]: String(owner.pid),
  [`${labelKey}.${OWNER_LABEL_SUFFIXES.host}`]: owner.host,
  [`${labelKey}.${OWNER_LABEL_SUFFIXES.pidNamespace}`]:
    owner.pidNamespace ?? "",
  [`${labelKey}.${OWNER_LABEL_SUFFIXES.bootId}`]: owner.bootId ?? "",
  [`${labelKey}.${EXPIRES_AT_LABEL_SUFFIX}`]: String(
    startedAt + TEST_CONTAINER_TTL_SECONDS,
  ),
});

/** States in which a container holds no live database */
const FINISHED_STATES: ReadonlySet<string> = new Set(["exited", "dead"]);

/** Whether the container is past its expires-at label */
const hasExpired = (container: ListedContainer, now: number): boolean => {
  const expiresAt = Number(container.expiresAt);

  return (
    container.expiresAt !== "" &&
    Number.isInteger(expiresAt) &&
    expiresAt > 0 &&
    now >= expiresAt
  );
};

/**
 * Whether a container may be removed as an orphan. One that has exited or
 * died holds no live database, so it always may, and so may one past its
 * expires-at, whoever owns it. Otherwise a running one only when its owner is
 * verifiably gone: started on this host, in this pid namespace, since this
 * boot, by a pid that is no longer running. Anything else is left alone: a
 * container in any other state (`created` by a run about to start it, paused,
 * restarting), or a running one from another host or namespace, an earlier
 * boot, an unknown namespace or boot, or with only the older pid label, which
 * belongs to a run this process cannot see
 */
export const isOrphanedContainer = (
  container: ListedContainer,
  self: ContainerOwner,
  isAlive: (pid: number) => boolean,
  now: number = nowInSeconds(),
): boolean => {
  if (FINISHED_STATES.has(container.state)) return true;
  if (hasExpired(container, now)) return true;
  if (container.state !== "running") return false;

  const pid = Number(container.pid);
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (!container.host || container.host !== self.host) return false;
  if (
    !self.pidNamespace ||
    container.pidNamespace !== self.pidNamespace ||
    !self.bootId ||
    container.bootId !== self.bootId
  ) {
    return false;
  }

  return !isAlive(pid);
};

/** Label suffixes `docker ps` lists after the pid label, in column order */
const LISTED_LABEL_SUFFIXES = [
  ...Object.values(OWNER_LABEL_SUFFIXES),
  EXPIRES_AT_LABEL_SUFFIX,
];

/**
 * The `docker ps --format` template: ID, state, the pid label, then each label
 * in LISTED_LABEL_SUFFIXES, tab-separated
 */
export const listFormat = (labelKey: string): string =>
  [
    "{{.ID}}",
    "{{.State}}",
    `{{.Label "${labelKey}"}}`,
    ...LISTED_LABEL_SUFFIXES.map(
      (suffix) => `{{.Label "${labelKey}.${suffix}"}}`,
    ),
  ].join("\t");

/**
 * Containers from `docker ps` output in the listFormat layout. A row with the
 * wrong number of columns or an ID that is not hex is dropped, so a malformed
 * row can never name a container to remove
 */
export const parseListedContainers = (output: string): ListedContainer[] =>
  output.split("\n").flatMap((line) => {
    const fields = line.split("\t");
    if (fields.length !== 3 + LISTED_LABEL_SUFFIXES.length) return [];

    const [
      id = "",
      state = "",
      pid = "",
      host = "",
      pidNamespace = "",
      bootId = "",
      expiresAt = "",
    ] = fields;
    if (!/^[0-9a-f]{12,64}$/.test(id)) return [];

    return [{ id, state, pid, host, pidNamespace, bootId, expiresAt }];
  });

/** What an orphan sweep consults, swappable in tests */
export interface SweepDeps {
  run?: Docker;
  self?: ContainerOwner;
  isAlive?: (pid: number) => boolean;
  now?: number;
}

/**
 * Remove the containers carrying `labelKey` that isOrphanedContainer allows,
 * by ID, and return their IDs
 */
export const sweepOrphanedContainers = (
  labelKey: string,
  {
    run = docker,
    self = currentOwner(),
    isAlive = isProcessAlive,
    now = nowInSeconds(),
  }: SweepDeps = {},
): string[] => {
  const listed = run([
    "ps",
    "-a",
    "--filter",
    `label=${labelKey}`,
    "--format",
    listFormat(labelKey),
  ]);
  if (listed.exitCode !== 0) return [];

  const orphanIds = parseListedContainers(listed.stdout)
    .filter((container) => isOrphanedContainer(container, self, isAlive, now))
    .map((container) => container.id);

  if (orphanIds.length > 0) run(["rm", "-f", ...orphanIds]);

  return orphanIds;
};
