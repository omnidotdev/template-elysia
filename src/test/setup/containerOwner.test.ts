import { describe, expect, it } from "bun:test";

import {
  TEST_CONTAINER_TTL_SECONDS,
  currentOwner,
  isOrphanedContainer,
  ownerLabels,
} from "./containerOwner";

import type { ContainerOwner, ListedContainer } from "./containerOwner";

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
    expect(ownerLabels("example-api.test-db", self, NOW)).toEqual({
      "example-api.test-db": "1000",
      "example-api.test-db.host": "host-a",
      "example-api.test-db.pidns": "pid:[4026531836]",
      "example-api.test-db.boot-id": "boot-1",
      "example-api.test-db.expires-at": String(
        NOW + TEST_CONTAINER_TTL_SECONDS,
      ),
    });
  });

  it("expires hours after the start, far beyond any suite", () => {
    const labels = ownerLabels("example-api.test-db", self);
    const expiresAt = Number(labels["example-api.test-db.expires-at"]);
    const now = Math.floor(Date.now() / 1000);

    expect(expiresAt - now).toBeGreaterThan(60 * 60);
    expect(expiresAt - now).toBeLessThanOrEqual(TEST_CONTAINER_TTL_SECONDS);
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

  it("ignores an expires-at that is not a positive whole number", () => {
    for (const expiresAt of ["", "soon", "0", "-5", "1.5"]) {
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
