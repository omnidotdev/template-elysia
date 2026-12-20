import { describe, expect, it } from "bun:test";

import {
  DEFAULT_TEST_CONTAINER_TTL_SECONDS,
  MIN_TEST_CONTAINER_TTL_SECONDS,
  currentOwner,
  describeDockerFailure,
  isOrphanedContainer,
  ownerLabels,
  startReaper,
  testContainerTtlSeconds,
} from "./containerOwner";

import type { ContainerOwner, ListedContainer, Spawn } from "./containerOwner";

const self: ContainerOwner = {
  pid: 1000,
  host: "host-a",
  pidNamespace: "pid:[4026531836]",
  bootId: "boot-1",
};

/** A container listed with labels for `owner` (pid 42 by default) */
const listed = (
  state: string,
  owner: Partial<ContainerOwner> = {},
): ListedContainer => {
  const full = { ...self, pid: 42, ...owner };
  return {
    id: "abc",
    state,
    pid: String(full.pid),
    host: full.host,
    pidNamespace: full.pidNamespace ?? "",
    bootId: full.bootId ?? "",
    expiresAt: "",
  };
};

/** A container labeled only with the bare pid, as older runs left them */
const pidOnly = (state: string): ListedContainer => ({
  id: "abc",
  state,
  pid: "42",
  host: "",
  pidNamespace: "",
  bootId: "",
  expiresAt: "",
});

const dead = () => false;
const alive = () => true;

/** Unix seconds standing in for now */
const NOW = 1_800_000_000;

describe("ownerLabels", () => {
  it("keeps the pid as the bare label value, with its context beside it", () => {
    expect(ownerLabels("example-api.test-db", self, NOW, 3600)).toEqual({
      "example-api.test-db": "1000",
      "example-api.test-db.host": "host-a",
      "example-api.test-db.pidns": "pid:[4026531836]",
      "example-api.test-db.boot-id": "boot-1",
      "example-api.test-db.expires-at": String(NOW + 3600),
    });
  });

  it("expires hours after the start, far beyond any suite", () => {
    const labels = ownerLabels("example-api.test-db", self);
    const expiresAt = Number(labels["example-api.test-db.expires-at"]);
    const now = Math.floor(Date.now() / 1000);

    expect(expiresAt - now).toBeGreaterThan(60 * 60);
    expect(expiresAt - now).toBeLessThanOrEqual(testContainerTtlSeconds());
  });

  it("describes this process", () => {
    const owner = currentOwner();
    expect(owner.pid).toBe(process.pid);
    expect(owner.host.length).toBeGreaterThan(0);
  });
});

describe("isOrphanedContainer", () => {
  it("removes a container that exited or died, whatever its labels", () => {
    for (const state of ["exited", "dead"]) {
      expect(isOrphanedContainer(pidOnly(state), self, alive)).toBe(true);
    }
  });

  it("never removes a created, paused or restarting container", () => {
    for (const state of ["created", "paused", "restarting"]) {
      expect(isOrphanedContainer(listed(state), self, dead)).toBe(false);
      expect(isOrphanedContainer(pidOnly(state), self, dead)).toBe(false);
    }
  });

  it("removes a running container whose owner here has exited", () => {
    expect(isOrphanedContainer(listed("running"), self, dead)).toBe(true);
  });

  it("keeps a running container whose owner is still running", () => {
    expect(isOrphanedContainer(listed("running"), self, alive)).toBe(false);
  });

  it("keeps a running container started on another host", () => {
    expect(
      isOrphanedContainer(listed("running", { host: "host-b" }), self, dead),
    ).toBe(false);
  });

  it("keeps a running container started in another pid namespace", () => {
    expect(
      isOrphanedContainer(
        listed("running", { pidNamespace: "pid:[4026532000]" }),
        self,
        dead,
      ),
    ).toBe(false);
  });

  it("keeps a running container started before this boot", () => {
    expect(
      isOrphanedContainer(listed("running", { bootId: "boot-0" }), self, dead),
    ).toBe(false);
  });

  it("keeps a running container when the namespace or boot is unknown", () => {
    expect(
      isOrphanedContainer(
        listed("running", { pidNamespace: null }),
        { ...self, pidNamespace: null },
        dead,
      ),
    ).toBe(false);
    expect(
      isOrphanedContainer(
        listed("running", { bootId: null }),
        { ...self, bootId: null },
        dead,
      ),
    ).toBe(false);
  });

  it("keeps a running container with only the older pid label", () => {
    expect(isOrphanedContainer(pidOnly("running"), self, dead)).toBe(false);
  });
});

describe("isOrphanedContainer expiry", () => {
  const expiring = (
    state: string,
    expiresAt: string,
    owner: Partial<ContainerOwner> = {},
  ): ListedContainer => ({ ...listed(state, owner), expiresAt });

  it("removes a container past its expires-at, whoever owns it", () => {
    for (const state of ["running", "created", "paused"]) {
      expect(
        isOrphanedContainer(
          expiring(state, String(NOW), { host: "host-b" }),
          self,
          alive,
          NOW,
        ),
      ).toBe(true);
    }
  });

  it("keeps a live run's container before its expires-at", () => {
    expect(
      isOrphanedContainer(
        expiring("running", String(NOW + 1)),
        self,
        alive,
        NOW,
      ),
    ).toBe(false);
    expect(
      isOrphanedContainer(
        expiring("running", String(NOW + 1), { host: "host-b" }),
        self,
        dead,
        NOW,
      ),
    ).toBe(false);
  });

  it("ignores an expires-at that is not strictly written digits", () => {
    for (const expiresAt of [
      "",
      "soon",
      "0",
      "-5",
      "1.5",
      "0x10",
      "1e3",
      " 5 ",
      "+7",
      "0b1",
      "007",
      "99999999999999999999",
    ]) {
      expect(
        isOrphanedContainer(
          expiring("running", expiresAt, { host: "host-b" }),
          self,
          dead,
          NOW,
        ),
      ).toBe(false);
    }
  });
});

describe("testContainerTtlSeconds", () => {
  const warnings: string[] = [];
  const warn = (message: string) => {
    warnings.push(message);
  };

  it("defaults to six hours when unset or empty", () => {
    warnings.length = 0;
    expect(testContainerTtlSeconds({}, warn)).toBe(
      DEFAULT_TEST_CONTAINER_TTL_SECONDS,
    );
    expect(
      testContainerTtlSeconds({ TEST_CONTAINER_TTL_SECONDS: "" }, warn),
    ).toBe(DEFAULT_TEST_CONTAINER_TTL_SECONDS);
    expect(DEFAULT_TEST_CONTAINER_TTL_SECONDS).toBe(6 * 60 * 60);
    expect(warnings).toEqual([]);
  });

  it("takes a strictly written override at or above the minimum", () => {
    warnings.length = 0;
    expect(
      testContainerTtlSeconds(
        { TEST_CONTAINER_TTL_SECONDS: String(MIN_TEST_CONTAINER_TTL_SECONDS) },
        warn,
      ),
    ).toBe(MIN_TEST_CONTAINER_TTL_SECONDS);
    expect(
      testContainerTtlSeconds({ TEST_CONTAINER_TTL_SECONDS: "86400" }, warn),
    ).toBe(86400);
    expect(warnings).toEqual([]);
  });

  it("falls back to the default, with a warning, on an unusable override", () => {
    for (const value of [
      String(MIN_TEST_CONTAINER_TTL_SECONDS - 1),
      "0",
      "-600",
      "600.5",
      "0x10",
      "1e3",
      " 900 ",
      "+900",
      "0b1",
      "6h",
    ]) {
      warnings.length = 0;
      expect(
        testContainerTtlSeconds({ TEST_CONTAINER_TTL_SECONDS: value }, warn),
      ).toBe(DEFAULT_TEST_CONTAINER_TTL_SECONDS);
      expect(warnings).toHaveLength(1);
    }
  });
});

describe("startReaper", () => {
  const ID = "a".repeat(64);

  const recordingSpawn = () => {
    const spawned: Parameters<Spawn>[0][] = [];
    let unrefs = 0;
    const spawn: Spawn = (options) => {
      spawned.push(options);
      return {
        unref: () => {
          unrefs += 1;
        },
      };
    };

    return { spawn, spawned, unrefs: () => unrefs };
  };

  it("watches the owner pid from its own process group", () => {
    const { spawn, spawned, unrefs } = recordingSpawn();

    startReaper(ID, 4242, spawn);

    expect(spawned).toHaveLength(1);
    expect(spawned[0]?.detached).toBe(true);
    expect(unrefs()).toBe(1);
  });

  it("passes the pid and ID as arguments, never as script text", () => {
    const { spawn, spawned } = recordingSpawn();

    startReaper(ID, 4242, spawn);

    expect(spawned[0]?.cmd).toEqual([
      "sh",
      "-c",
      'while kill -0 "$1" 2>/dev/null; do sleep 1; done; docker rm -f "$2" >/dev/null 2>&1',
      "sh",
      "4242",
      ID,
    ]);
    expect(spawned[0]?.cmd[2]).not.toContain("4242");
    expect(spawned[0]?.cmd[2]).not.toContain(ID);
  });

  it("refuses anything but a full container ID", () => {
    const { spawn, spawned } = recordingSpawn();

    for (const id of [
      "",
      "a".repeat(12),
      "a".repeat(63),
      "a".repeat(65),
      "A".repeat(64),
      `${"a".repeat(63)};`,
      `$(rm -rf ~)${"a".repeat(53)}`,
      "my-container-name",
    ]) {
      expect(() => startReaper(id, 4242, spawn)).toThrow();
    }
    expect(spawned).toEqual([]);
  });

  it("refuses anything but a positive owner pid", () => {
    const { spawn, spawned } = recordingSpawn();

    for (const pid of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => startReaper(ID, pid, spawn)).toThrow();
    }
    expect(spawned).toEqual([]);
  });
});

describe("describeDockerFailure", () => {
  const result = (fields: {
    exitCode?: number | null;
    exitedDueToTimeout?: boolean;
    signalCode?: string;
    stdout?: string;
    stderr?: string;
  }) => ({
    exitCode: fields.exitCode === undefined ? 1 : fields.exitCode,
    exitedDueToTimeout: fields.exitedDueToTimeout,
    signalCode: fields.signalCode ?? null,
    stdout: fields.stdout ?? "",
    stderr: fields.stderr ?? "",
  });

  it("says a killed command timed out, and after how long", () => {
    expect(
      describeDockerFailure(
        result({ exitCode: null, exitedDueToTimeout: true }),
        300_000,
      ),
    ).toBe("timed out after 300000ms");
  });

  it("reads the timeout from a real spawn Bun killed", () => {
    const killed = Bun.spawnSync({ cmd: ["sleep", "5"], timeout: 50 });

    expect(describeDockerFailure(killed, 50)).toBe("timed out after 50ms");
  });

  it("names the signal that killed a command without a timeout", () => {
    expect(
      describeDockerFailure(
        result({ exitCode: null, signalCode: "SIGKILL", stderr: "partial" }),
        300_000,
      ),
    ).toBe("was killed by SIGKILL");
  });

  it("reads the signal from a real spawn killed from outside", () => {
    const killed = Bun.spawnSync({ cmd: ["sh", "-c", "kill -KILL $$"] });

    expect(describeDockerFailure(killed, 300_000)).toBe(
      "was killed by SIGKILL",
    );
  });

  it("reports a malformed ID from a command that exited 0 before stderr", () => {
    expect(
      describeDockerFailure(
        result({
          exitCode: 0,
          stdout: "not-an-id\n",
          stderr: "WARNING: image platform does not match\n",
        }),
        1,
      ),
    ).toBe('exited 0 with unexpected output "not-an-id"');
    expect(describeDockerFailure(result({ exitCode: 0 }), 1)).toBe(
      'exited 0 with unexpected output ""',
    );
  });

  it("otherwise reports stderr, then stdout, then the exit code", () => {
    expect(
      describeDockerFailure(
        result({ stderr: "docker: Error response from daemon\n" }),
        1,
      ),
    ).toBe("docker: Error response from daemon");
    expect(describeDockerFailure(result({ stdout: "abc\n" }), 1)).toBe(
      'unexpected output "abc"',
    );
    expect(describeDockerFailure(result({ exitCode: 125 }), 1)).toBe(
      "exit code 125",
    );
    expect(describeDockerFailure(result({ exitCode: null }), 1)).toBe(
      "exit code none",
    );
  });
});
