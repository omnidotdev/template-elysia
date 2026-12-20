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
 * whoever owns it, unless `TEST_CONTAINER_TTL_SECONDS` overrides it. Far
 * beyond any suite, it backs up the owner checks for a container whose owner
 * can never be verified as gone: a run whose reaper was killed, or one from
 * another host, pid namespace or boot
 */
export const DEFAULT_TEST_CONTAINER_TTL_SECONDS = 6 * 60 * 60;

/**
 * The shortest TTL an override may set. Any run's sweep removes a container
 * past its TTL, live or not, so a TTL shorter than the longest suite lets
 * another run delete a live database mid-suite: an override must exceed the
 * longest suite
 */
export const MIN_TEST_CONTAINER_TTL_SECONDS = 60 * 60;

/** Digits only, no sign, no leading zero: rejects "0x10", "1e3", " 5 ", "+7" */
const POSITIVE_INTEGER = /^[1-9]\d*$/;

/** A strictly written positive integer, or null */
export const parsePositiveInteger = (value: string): number | null => {
  if (!POSITIVE_INTEGER.test(value)) return null;

  const parsed = Number(value);

  return Number.isSafeInteger(parsed) ? parsed : null;
};

/**
 * The container TTL in seconds: `TEST_CONTAINER_TTL_SECONDS` when it is a
 * positive integer of at least MIN_TEST_CONTAINER_TTL_SECONDS, otherwise the
 * default, with a warning when the override was set but unusable
 */
export const testContainerTtlSeconds = (
  env: Record<string, string | undefined> = process.env,
  warn: (message: string) => void = console.warn,
): number => {
  const raw = env.TEST_CONTAINER_TTL_SECONDS;
  if (raw === undefined || raw === "") {
    return DEFAULT_TEST_CONTAINER_TTL_SECONDS;
  }

  const parsed = parsePositiveInteger(raw);
  if (parsed === null || parsed < MIN_TEST_CONTAINER_TTL_SECONDS) {
    warn(
      `TEST_CONTAINER_TTL_SECONDS must be a whole number of seconds, at least ${MIN_TEST_CONTAINER_TTL_SECONDS} and longer than your longest test suite; using ${DEFAULT_TEST_CONTAINER_TTL_SECONDS}`,
    );

    return DEFAULT_TEST_CONTAINER_TTL_SECONDS;
  }

  return parsed;
};

/**
 * How long a docker command may run before it is killed, so a stalled daemon
 * fails the run instead of hanging it. Generous: on a loaded machine even
 * `docker rm -f` has taken tens of seconds
 */
export const DOCKER_TIMEOUT_MS = 60_000;

/** Runs a docker command, returning its exit code and stdout */
export type Docker = (args: string[]) => { exitCode: number; stdout: string };

/** Runs docker, bounded by DOCKER_TIMEOUT_MS. A killed command fails (-1) */
export const docker: Docker = (args) => {
  const result = Bun.spawnSync({
    cmd: ["docker", ...args],
    timeout: DOCKER_TIMEOUT_MS,
  });

  return {
    exitCode: result.exitCode ?? -1,
    stdout: result.stdout.toString(),
  };
};

/** What a finished docker command reported, as Bun.spawnSync returns it */
export interface DockerResult {
  exitCode: number | null;
  exitedDueToTimeout?: boolean;
  signalCode?: string | null;
  stdout: { toString: () => string };
  stderr: { toString: () => string };
}

/**
 * Why a docker command failed, for an error message: that it was killed after
 * `timeoutMs`, or by which signal; for a command that exited 0, the output it
 * printed instead of what was expected (its stderr may hold only warnings);
 * otherwise its stderr, else what it printed, else its exit code
 */
export const describeDockerFailure = (
  result: DockerResult,
  timeoutMs: number,
): string => {
  if (result.exitedDueToTimeout) return `timed out after ${timeoutMs}ms`;
  if (result.exitCode === null && result.signalCode) {
    return `was killed by ${result.signalCode}`;
  }

  const stdout = result.stdout.toString().trim();
  if (result.exitCode === 0) {
    return `exited 0 with unexpected output ${JSON.stringify(stdout)}`;
  }

  const stderr = result.stderr.toString().trim();
  if (stderr) return stderr;
  if (stdout) return `unexpected output ${JSON.stringify(stdout)}`;

  return `exit code ${result.exitCode ?? "none"}`;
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
  ttlSeconds: number = testContainerTtlSeconds(),
): Record<string, string> => ({
  [labelKey]: String(owner.pid),
  [`${labelKey}.${OWNER_LABEL_SUFFIXES.host}`]: owner.host,
  [`${labelKey}.${OWNER_LABEL_SUFFIXES.pidNamespace}`]:
    owner.pidNamespace ?? "",
  [`${labelKey}.${OWNER_LABEL_SUFFIXES.bootId}`]: owner.bootId ?? "",
  [`${labelKey}.${EXPIRES_AT_LABEL_SUFFIX}`]: String(startedAt + ttlSeconds),
});

/** States in which a container holds no live database */
const FINISHED_STATES: ReadonlySet<string> = new Set(["exited", "dead"]);

/**
 * Whether the container is past its expires-at label. Only a strictly written
 * positive integer counts, so a malformed label never expires a container
 */
const hasExpired = (container: ListedContainer, now: number): boolean => {
  const expiresAt = parsePositiveInteger(container.expiresAt);

  return expiresAt !== null && now >= expiresAt;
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
 * by ID, and return the IDs `docker rm` reported removing. `docker rm` prints
 * each container it removed, so an ID that was requested but not removed (gone
 * already, or the daemon refused) is not reported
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
  if (orphanIds.length === 0) return [];

  const removed = new Set(
    run(["rm", "-f", ...orphanIds])
      .stdout.split("\n")
      .map((line) => line.trim()),
  );

  return orphanIds.filter((id) => removed.has(id));
};

/** Starts a process, as Bun.spawn does */
export type Spawn = (options: {
  cmd: string[];
  stdio: ["ignore", "ignore", "ignore"];
  detached: boolean;
}) => { unref: () => void };

/**
 * Start a reaper that removes the container once the owner process exits,
 * however it exits. `bun test` emits no `exit` event, and a hook that times
 * out or a killed run skips the preload's teardown. The reaper runs in its
 * own process group, so the Ctrl-C that stops the run does not stop it too.
 * The pid and ID reach the shell as positional arguments, never as script
 * text. Limits: a reaper killed directly, or a pid reused within its ~1s
 * poll, leaves the container to the orphan sweep and its expires-at label
 */
export const startReaper = (
  containerId: string,
  ownerPid: number = process.pid,
  spawn: Spawn = Bun.spawn,
): void => {
  if (!/^[0-9a-f]{64}$/.test(containerId)) {
    throw new Error(
      `Reaper needs a full container ID, got ${JSON.stringify(containerId)}`,
    );
  }
  if (!Number.isSafeInteger(ownerPid) || ownerPid <= 0) {
    throw new Error(`Reaper needs a positive owner pid, got ${ownerPid}`);
  }

  spawn({
    cmd: [
      "sh",
      "-c",
      'while kill -0 "$1" 2>/dev/null; do sleep 1; done; docker rm -f "$2" >/dev/null 2>&1',
      "sh",
      String(ownerPid),
      containerId,
    ],
    stdio: ["ignore", "ignore", "ignore"],
    detached: true,
  }).unref();
};
