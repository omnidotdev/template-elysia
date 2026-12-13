import { describe, expect, test } from "bun:test";

import { isDeniedByWarden } from "lib/authz";

const request = {
  userId: "idp-user",
  organizationId: "org-1",
  relation: "member" as const,
};

describe("isDeniedByWarden", () => {
  test("an explicit denial is enforced when WARDEN_ENFORCE is on", async () => {
    expect(
      await isDeniedByWarden(request, {
        check: async () => false,
        enforced: () => true,
      }),
    ).toBe(true);
  });

  test("a denial in shadow mode is only logged", async () => {
    expect(
      await isDeniedByWarden(request, {
        check: async () => false,
        enforced: () => false,
      }),
    ).toBe(false);
  });

  test("an allowed check never denies", async () => {
    expect(
      await isDeniedByWarden(request, {
        check: async () => true,
        enforced: () => true,
      }),
    ).toBe(false);
  });

  test("an unreachable Warden falls back to the claims", async () => {
    expect(
      await isDeniedByWarden(request, {
        check: async () => {
          throw new Error("ECONNREFUSED");
        },
        enforced: () => true,
      }),
    ).toBe(false);
  });

  test("a caller without an IDP id is not checked", async () => {
    let called = false;

    expect(
      await isDeniedByWarden(
        { ...request, userId: undefined },
        {
          check: async () => {
            called = true;
            return false;
          },
          enforced: () => true,
        },
      ),
    ).toBe(false);
    expect(called).toBe(false);
  });
});
