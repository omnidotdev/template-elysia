import { describe, expect, it } from "bun:test";

import {
  assertContainerRunning,
  parsePublishedPort,
  readPublishedPort,
} from "./containerPort";

import type { Docker } from "./containerOwner";

/** A docker stand-in answering `inspect` and `port` for one container */
const fakeDocker =
  (state: { running: string; port: string }): Docker =>
  (args) => {
    if (args[0] === "inspect") return { exitCode: 0, stdout: state.running };
    if (args[0] === "port") return { exitCode: 0, stdout: state.port };

    return { exitCode: 1, stdout: "" };
  };

describe("parsePublishedPort", () => {
  it("reads the loopback binding", () => {
    expect(parsePublishedPort("127.0.0.1:49153\n")).toBe(49153);
  });

  it("ignores bindings on other interfaces", () => {
    expect(parsePublishedPort("0.0.0.0:49153\n[::]:49153\n")).toBeNull();
    expect(parsePublishedPort("0.0.0.0:1\n127.0.0.1:49154\n")).toBe(49154);
  });

  it("returns null for no binding or garbage", () => {
    expect(parsePublishedPort("")).toBeNull();
    expect(parsePublishedPort("Error: No public port")).toBeNull();
    expect(parsePublishedPort("127.0.0.1:0")).toBeNull();
    expect(parsePublishedPort("127.0.0.1:70000")).toBeNull();
  });
});

describe("readPublishedPort", () => {
  it("returns the port docker reported for a running container", () => {
    const run = fakeDocker({ running: "true\n", port: "127.0.0.1:50001\n" });

    expect(readPublishedPort("abc123", run)).toBe(50001);
  });

  it("fails fast when the container has exited", () => {
    const run = fakeDocker({ running: "false\n", port: "127.0.0.1:50001\n" });

    expect(() => readPublishedPort("abc123", run)).toThrow("not running");
  });

  it("fails when the container is gone", () => {
    const run: Docker = () => ({ exitCode: 1, stdout: "" });

    expect(() => readPublishedPort("abc123", run)).toThrow("not running");
  });

  it("fails when no loopback port was published", () => {
    const run = fakeDocker({ running: "true\n", port: "" });

    expect(() => readPublishedPort("abc123", run)).toThrow(
      "published no loopback port",
    );
  });
});

describe("assertContainerRunning", () => {
  it("passes for a running container and throws for an exited one", () => {
    expect(() =>
      assertContainerRunning(
        "abc123",
        fakeDocker({ running: "true", port: "" }),
      ),
    ).not.toThrow();
    expect(() =>
      assertContainerRunning(
        "abc123",
        fakeDocker({ running: "false", port: "" }),
      ),
    ).toThrow("not running");
  });
});
