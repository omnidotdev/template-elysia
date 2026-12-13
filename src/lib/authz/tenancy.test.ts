import { describe, expect, test } from "bun:test";

import {
  authorizeMutation,
  decodeNodeId,
  observerIdsOf,
  organizationIdsOf,
} from "lib/authz/tenancy";

import type { OrganizationClaim } from "@omnidotdev/providers";
import type { MutationRule } from "lib/authz/tenancy";
import type { SelectUser } from "lib/db/schema";

const ROW = "1a000000-0000-4000-8000-00000000000a";

const nodeId = (value: unknown) =>
  Buffer.from(JSON.stringify(value)).toString("base64");

const observer = {
  id: "8a000000-0000-4000-8000-00000000000a",
  identityProviderId: "9a000000-0000-4000-8000-00000000000a",
} as SelectUser;

const claim = (id: string, roles: string[] = ["owner"]) =>
  ({
    id,
    name: "A",
    slug: "a",
    type: "team",
    roles,
    teams: [],
  }) as OrganizationClaim;

const byRowId: MutationRule = {
  table: "workspace",
  keyPath: ["rowId"],
  keyKind: "rowId",
  admin: false,
};

/** The error code a rejected authorization carries */
const codeOf = async (promise: Promise<void>) =>
  promise.then(
    () => null,
    (err: { extensions?: { code?: string } }) => err.extensions?.code,
  );

describe("decodeNodeId", () => {
  test("reads the primary key of the named type", () => {
    expect(decodeNodeId(nodeId(["Workspace", ROW]), "Workspace")).toBe(ROW);
  });

  test("refuses another type, a non-UUID key, and garbage", () => {
    expect(decodeNodeId(nodeId(["Post", ROW]), "Workspace")).toBeNull();
    expect(
      decodeNodeId(nodeId(["Workspace", "1 OR 1=1"]), "Workspace"),
    ).toBeNull();
    expect(decodeNodeId("not base64 json", "Workspace")).toBeNull();
    expect(decodeNodeId(42, "Workspace")).toBeNull();
  });
});

describe("read scope", () => {
  test("keeps only UUID org ids from the claims", () => {
    expect(organizationIdsOf([claim(ROW), claim("not-a-uuid")])).toEqual([ROW]);
    expect(organizationIdsOf(null)).toEqual([]);
  });

  test("scopes user-owned rows to the caller", () => {
    expect(observerIdsOf(observer)).toEqual([observer.id]);
    expect(observerIdsOf(null)).toEqual([]);
  });
});

describe("authorizeMutation", () => {
  test("refuses an anonymous caller", async () => {
    expect(
      await codeOf(authorizeMutation(byRowId, { rowId: ROW }, null, [])),
    ).toBe("UNAUTHENTICATED");
  });

  test("refuses a missing or malformed key instead of letting it through", async () => {
    for (const input of [{}, { rowId: "x" }, null])
      expect(
        await codeOf(authorizeMutation(byRowId, input, observer, [claim(ROW)])),
      ).toBe("NOT_FOUND");

    expect(
      await codeOf(
        authorizeMutation(
          {
            ...byRowId,
            keyPath: ["id"],
            keyKind: "nodeId",
            typeName: "Workspace",
          },
          { id: nodeId(["Post", ROW]) },
          observer,
          [claim(ROW)],
        ),
      ),
    ).toBe("NOT_FOUND");
  });

  test("an organization key needs a membership claim, and admin rules an admin role", async () => {
    const createInOrg: MutationRule = {
      table: "organization",
      keyPath: ["organizationId"],
      keyKind: "rowId",
      admin: true,
    };
    const input = { organizationId: ROW };

    expect(
      await codeOf(authorizeMutation(createInOrg, input, observer, [])),
    ).toBe("NOT_FOUND");
    expect(
      await codeOf(
        authorizeMutation(createInOrg, input, observer, [
          claim(ROW, ["member"]),
        ]),
      ),
    ).toBe("FORBIDDEN");
  });

  test("an author path must name the caller", async () => {
    const authoredInOrg: MutationRule = {
      table: "organization",
      keyPath: ["document", "organizationId"],
      keyKind: "rowId",
      admin: false,
      selfPath: ["document", "authorId"],
    };

    expect(
      await codeOf(
        authorizeMutation(
          authoredInOrg,
          { document: { organizationId: ROW, authorId: ROW } },
          observer,
          [claim(ROW, ["member"])],
        ),
      ),
    ).toBe("FORBIDDEN");
  });

  test("a user key must be the caller's own", async () => {
    const asAuthor: MutationRule = {
      table: "user",
      keyPath: ["authorId"],
      keyKind: "rowId",
      admin: false,
    };

    expect(
      await codeOf(
        authorizeMutation(asAuthor, { authorId: ROW }, observer, [claim(ROW)]),
      ),
    ).toBe("NOT_FOUND");
  });
});
