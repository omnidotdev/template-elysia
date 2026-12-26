import { describe, expect, test } from "bun:test";

import { deletedIdentityContractMismatches } from "@omnidotdev/providers/deleted-identity";

import { deletedIdentityTable } from "./deletedIdentity.table";

describe("deleted identity table", () => {
  test("matches the contract the providers guard reads and writes", () => {
    expect(deletedIdentityContractMismatches(deletedIdentityTable)).toEqual([]);
  });
});
