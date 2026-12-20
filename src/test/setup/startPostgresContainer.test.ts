import { describe, expect, it } from "bun:test";

import {
  DEFAULT_TEST_CONTAINER_TTL_SECONDS,
  EXPIRES_AT_LABEL_SUFFIX,
  OWNER_LABEL_SUFFIXES,
  listFormat,
  ownerLabels,
} from "./containerOwner";
import { cleanupOrphanedContainers } from "./startPostgresContainer";
import { CONTAINER_LABEL } from "./testDatabaseUrl";

import type { ContainerOwner, Docker } from "./containerOwner";

/** Unix seconds standing in for now */
const NOW = 1_800_000_000;

const self: ContainerOwner = {
  pid: 1000,
  host: "host-a",
  pidNamespace: "pid:[4026531836]",
  bootId: "boot-1",
};

/** Pids the stand-in process table reports as running */
const RUNNING_PIDS = new Set([self.pid, 2000]);
const isAlive = (pid: number) => RUNNING_PIDS.has(pid);

/** A container as the stand-in daemon holds it */
interface FakeContainer {
  id: string;
  state: string;
  labels: Record<string, string>;
}

/** Labels for a container `owner` started at `startedAt` */
const labelsFor = (
  owner: Partial<ContainerOwner>,
  startedAt = NOW - 60,
): Record<string, string> =>
  ownerLabels(
    CONTAINER_LABEL,
    { ...self, ...owner },
    startedAt,
    DEFAULT_TEST_CONTAINER_TTL_SECONDS,
  );

/**
 * A stand-in docker CLI: `ps` renders the requested --format template for
 * each container carrying the filtered label, as the real daemon does, and
 * `rm` calls are recorded whole and print each ID removed, as the real CLI
 * does
 */
const fakeDocker = (
  containers: FakeContainer[],
  extraRows: string[] = [],
  // IDs the daemon refuses to remove: `docker rm` leaves them out of stdout
  refused: string[] = [],
) => {
  const removed: string[][] = [];
  const calls: string[][] = [];

  const run: Docker = (args) => {
    calls.push(args);

    if (args[0] === "ps") {
      const filter = args[args.indexOf("--filter") + 1] ?? "";
      const format = args[args.indexOf("--format") + 1] ?? "";
      const labelKey = filter.replace(/^label=/, "");

      const rows = containers
        .filter((container) => labelKey in container.labels)
        .map((container) =>
          format
            .replaceAll("{{.ID}}", container.id)
            .replaceAll("{{.State}}", container.state)
            .replace(
              /\{\{\.Label "([^"]+)"\}\}/g,
              (_, key: string) => container.labels[key] ?? "",
            ),
        );

      return { exitCode: 0, stdout: `${[...rows, ...extraRows].join("\n")}\n` };
    }

    if (args[0] === "rm") {
      removed.push(args);
      const ids = args.slice(2).filter((id) => !refused.includes(id));
      return {
        exitCode: ids.length === args.length - 2 ? 0 : 1,
        stdout: ids.map((id) => `${id}\n`).join(""),
      };
    }

    return { exitCode: 1, stdout: "" };
  };

  return { run, removed, calls };
};

const id = (n: number) => n.toString(16).padStart(12, "0");

describe("cleanupOrphanedContainers", () => {
  it("lists ID, state, the pid label, then the owner labels in order", () => {
    expect(listFormat(CONTAINER_LABEL).split("\t")).toEqual([
      "{{.ID}}",
      "{{.State}}",
      `{{.Label "${CONTAINER_LABEL}"}}`,
      ...Object.values(OWNER_LABEL_SUFFIXES).map(
        (suffix) => `{{.Label "${CONTAINER_LABEL}.${suffix}"}}`,
      ),
      `{{.Label "${CONTAINER_LABEL}.${EXPIRES_AT_LABEL_SUFFIX}"}}`,
    ]);
  });

  it("asks docker for this repo's label in that format", async () => {
    const { run, calls } = fakeDocker([]);

    await cleanupOrphanedContainers({ run, self, isAlive, now: NOW });

    expect(calls[0]).toEqual([
      "ps",
      "-a",
      "--filter",
      `label=${CONTAINER_LABEL}`,
      "--format",
      listFormat(CONTAINER_LABEL),
    ]);
  });

  it("removes exactly the orphans, by ID", async () => {
    const containers: FakeContainer[] = [
      // Exited: holds no live database, whoever ran it
      {
        id: id(1),
        state: "exited",
        labels: labelsFor({ pid: 2000, host: "host-b" }),
      },
      // Running, started here by a pid that has exited
      { id: id(2), state: "running", labels: labelsFor({ pid: 3000 }) },
      // Running, started here by a pid that is still running
      { id: id(3), state: "running", labels: labelsFor({ pid: 2000 }) },
      // Running, from another host, so its pid means nothing here
      {
        id: id(4),
        state: "running",
        labels: labelsFor({ pid: 3000, host: "host-b" }),
      },
      // Running, past its expires-at, owner still running elsewhere
      {
        id: id(5),
        state: "running",
        labels: labelsFor({ pid: 2000, host: "host-b" }, NOW - 7 * 60 * 60),
      },
      // Running, from another pid namespace, not yet expired
      {
        id: id(6),
        state: "running",
        labels: labelsFor({ pid: 3000, pidNamespace: "pid:[4026532000]" }),
      },
      // Created by a run about to start it
      { id: id(7), state: "created", labels: labelsFor({ pid: 3000 }) },
      // Running, with only the older bare pid label
      {
        id: id(8),
        state: "running",
        labels: { [CONTAINER_LABEL]: "3000" },
      },
      // Dead
      { id: id(9), state: "dead", labels: labelsFor({ pid: 2000 }) },
      // Another repo's container: never listed for this label
      {
        id: id(10),
        state: "exited",
        labels: { "other-api.test-db": "3000" },
      },
    ];
    const { run, removed } = fakeDocker(containers);

    const result = await cleanupOrphanedContainers({
      run,
      self,
      isAlive,
      now: NOW,
    });

    expect(result).toEqual([id(1), id(2), id(5), id(9)]);
    expect(removed).toEqual([["rm", "-f", id(1), id(2), id(5), id(9)]]);
  });

  it("removes a container whose expires-at has just passed", async () => {
    const { run, removed } = fakeDocker([
      {
        id: id(1),
        state: "running",
        labels: labelsFor(
          { pid: 2000 },
          NOW - DEFAULT_TEST_CONTAINER_TTL_SECONDS,
        ),
      },
      {
        id: id(2),
        state: "running",
        labels: labelsFor(
          { pid: 2000 },
          NOW - DEFAULT_TEST_CONTAINER_TTL_SECONDS + 1,
        ),
      },
    ]);

    await cleanupOrphanedContainers({ run, self, isAlive, now: NOW });

    expect(removed).toEqual([["rm", "-f", id(1)]]);
  });

  it("reports only the IDs docker rm removed", async () => {
    const { run, removed } = fakeDocker(
      [
        { id: id(1), state: "exited", labels: labelsFor({ pid: 3000 }) },
        { id: id(2), state: "exited", labels: labelsFor({ pid: 3000 }) },
      ],
      [],
      [id(2)],
    );

    const result = await cleanupOrphanedContainers({
      run,
      self,
      isAlive,
      now: NOW,
    });

    expect(removed).toEqual([["rm", "-f", id(1), id(2)]]);
    expect(result).toEqual([id(1)]);
  });

  it("never removes a container named by a malformed row", async () => {
    const tabbed = labelsFor({ pid: 3000 });
    tabbed[`${CONTAINER_LABEL}.host`] = "host-a\tinjected";

    const { run, removed } = fakeDocker(
      [{ id: id(1), state: "running", labels: tabbed }],
      [
        "",
        "not a container row",
        // A finished container whose ID is not hex
        ["NOTHEX000000", "exited", "3000", "host-a", "", "", ""].join("\t"),
        // Too few columns
        [id(2), "exited", "3000"].join("\t"),
        // Too many columns
        [id(3), "exited", "3000", "host-a", "", "", "", "extra"].join("\t"),
        // An option where the ID belongs
        ["--all", "exited", "3000", "host-a", "", "", ""].join("\t"),
      ],
    );

    const result = await cleanupOrphanedContainers({
      run,
      self,
      isAlive,
      now: NOW,
    });

    expect(result).toEqual([]);
    expect(removed).toEqual([]);
  });

  it("removes nothing when docker cannot list containers", async () => {
    const calls: string[][] = [];
    const run: Docker = (args) => {
      calls.push(args);
      return { exitCode: 1, stdout: `${id(1)}\texited\t3000\t\t\t\t` };
    };

    expect(
      await cleanupOrphanedContainers({ run, self, isAlive, now: NOW }),
    ).toEqual([]);
    expect(calls.map((args) => args[0])).toEqual(["ps"]);
  });

  it("removes nothing when docker is missing", async () => {
    const run: Docker = () => {
      throw new Error("docker: not found");
    };

    expect(
      await cleanupOrphanedContainers({ run, self, isAlive, now: NOW }),
    ).toEqual([]);
  });
});
