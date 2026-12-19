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
}

/** Label key suffixes for where the owner pid lives, beside the pid label */
export const OWNER_LABEL_SUFFIXES = {
  host: "host",
  pidNamespace: "pidns",
  bootId: "boot-id",
} as const;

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
 * The labels naming an owner. The pid stays the bare value of `labelKey`, so
 * checkouts that predate the other labels still read it
 */
export const ownerLabels = (
  labelKey: string,
  owner: ContainerOwner,
): Record<string, string> => ({
  [labelKey]: String(owner.pid),
  [`${labelKey}.${OWNER_LABEL_SUFFIXES.host}`]: owner.host,
  [`${labelKey}.${OWNER_LABEL_SUFFIXES.pidNamespace}`]:
    owner.pidNamespace ?? "",
  [`${labelKey}.${OWNER_LABEL_SUFFIXES.bootId}`]: owner.bootId ?? "",
});

/** States in which a container holds no live database */
const FINISHED_STATES: ReadonlySet<string> = new Set(["exited", "dead"]);

/**
 * Whether a container may be removed as an orphan. One that has exited or
 * died holds no live database, so it always may. A running one only when its
 * owner is verifiably gone: started on this host, in this pid namespace,
 * since this boot, by a pid that is no longer running. Anything else is left
 * alone: a container in any other state (`created` by a run about to start
 * it, paused, restarting), or a running one from another host or namespace,
 * an earlier boot, an unknown namespace or boot, or with only the older pid
 * label, which belongs to a run this process cannot see
 */
export const isOrphanedContainer = (
  container: ListedContainer,
  self: ContainerOwner,
  isProcessAlive: (pid: number) => boolean,
): boolean => {
  if (FINISHED_STATES.has(container.state)) return true;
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

  return !isProcessAlive(pid);
};
