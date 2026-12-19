import { describe, expect, it } from "bun:test";

import {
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
});

const dead = () => false;
const alive = () => true;

describe("ownerLabels", () => {
  it("keeps the pid as the bare label value, with its context beside it", () => {
    expect(ownerLabels("example-api.test-db", self)).toEqual({
      "example-api.test-db": "1000",
      "example-api.test-db.host": "host-a",
      "example-api.test-db.pidns": "pid:[4026531836]",
      "example-api.test-db.boot-id": "boot-1",
    });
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
