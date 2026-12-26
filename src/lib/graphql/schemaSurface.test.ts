import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  assertSchemaSurface,
  findGeneratedCrudMutations,
  findTableReadFields,
  listRootFields,
  loadSchema,
} from "@omnidotdev/providers/graphql-surface";
import { schema as executableSchema } from "generated/graphql/schema.executable";
import {
  getNamedType,
  isInputObjectType,
  isObjectType,
  printSchema,
} from "graphql";
import { makeSchema } from "postgraphile";

import graphilePreset from "lib/config/graphile.config";
import { TENANT_SCOPED_FIELDS } from "lib/graphql/plugins/tenantScope.plugin";

import type { SchemaSurfacePolicy } from "@omnidotdev/providers/graphql-surface";

/**
 * Reviewed GraphQL surface. Every table read is scoped to the caller (user
 * rows and posts to their own, workspaces to their org memberships) and every
 * write is checked by TenantScopePlugin. A new table or root field fails here
 * until its authorization is reviewed
 */
const SDL_PATH = join(
  import.meta.dir,
  "../../generated/graphql/schema.graphql",
);
const schema = loadSchema(SDL_PATH);
const { Query, Mutation, Subscription } = listRootFields(schema);

const POLICY: SchemaSurfacePolicy = {
  Query: {
    ...Object.fromEntries(
      Query.filter((field) => TENANT_SCOPED_FIELDS.Query?.has(field)).map(
        (field) => [field, "caller's own rows or orgs via TenantScopePlugin"],
      ),
    ),
    id: "Relay node id of the root query (no data)",
  },
  Mutation: Object.fromEntries(
    Mutation.filter((field) => TENANT_SCOPED_FIELDS.Mutation?.has(field)).map(
      (field) => [
        field,
        "ownership, org membership, role, and Warden via TenantScopePlugin",
      ],
    ),
  ),
};

/** Tables whose rows are scoped, by GraphQL type */
const TENANT_TYPES = new Set(["User", "Post", "Workspace"]);

describe("GraphQL schema surface", () => {
  test("matches the reviewed policy", () => {
    assertSchemaSurface(schema, POLICY);
    expect(Subscription).toEqual([]);
  });

  test("deleted accounts stay out of the schema", () => {
    // No type, query, or mutation: a generated delete would let a deleted
    // account sign in and be created again
    expect(schema.getType("DeletedIdentity")).toBeUndefined();
    expect(printSchema(schema)).not.toMatch(/deletedIdentit/i);
    expect(printSchema(executableSchema)).not.toMatch(/deletedIdentit/i);
  });

  test("every table read is tenant scoped", () => {
    const reads = findTableReadFields(schema);

    expect(reads.length).toBeGreaterThan(0);
    for (const field of reads)
      expect(TENANT_SCOPED_FIELDS.Query).toContain(field);
  });

  test("every generated write is tenant scoped", () => {
    const writes = findGeneratedCrudMutations(schema);

    expect(writes.length).toBeGreaterThan(0);
    for (const field of writes)
      expect(TENANT_SCOPED_FIELDS.Mutation).toContain(field);
  });

  test("every list relation into a tenant table is scoped", () => {
    for (const type of Object.values(schema.getTypeMap())) {
      if (!isObjectType(type) || !TENANT_TYPES.has(type.name)) continue;

      for (const field of Object.values(type.getFields())) {
        const target = getNamedType(field.type).name;
        const isList = target.endsWith("Connection");

        if (isList && TENANT_TYPES.has(target.replace(/Connection$/, "")))
          expect(TENANT_SCOPED_FIELDS[type.name]).toContain(field.name);
      }
    }
  });

  test("every scope rule names a real field", () => {
    // wrapPlans silently skips a name that matches no field, so a renamed or
    // removed field would leave its rule guarding nothing
    for (const [typeName, fields] of Object.entries(TENANT_SCOPED_FIELDS)) {
      const type = schema.getType(typeName);

      expect(isObjectType(type)).toBe(true);
      if (!isObjectType(type)) continue;

      for (const field of fields)
        expect(Object.keys(type.getFields())).toContain(field);
    }
  });

  test("writes that cannot be scoped are not exposed", () => {
    for (const field of [
      "createUser",
      "updateUser",
      "updateUserById",
      "updateUserByIdentityProviderId",
      "deleteUser",
      "deleteUserById",
      "deleteUserByIdentityProviderId",
    ])
      expect(Mutation).not.toContain(field);

    expect(Query).not.toContain("node");
  });

  test("no patch can move a row to another tenant, parent, or author", () => {
    const frozen: Record<string, string[]> = {
      WorkspacePatch: ["rowId", "organizationId"],
      PostPatch: ["rowId", "authorId"],
    };

    for (const [patch, fields] of Object.entries(frozen)) {
      const type = schema.getType(patch);

      expect(isInputObjectType(type)).toBe(true);
      if (!isInputObjectType(type)) continue;

      for (const field of fields)
        expect(Object.keys(type.getFields())).not.toContain(field);
    }
  });

  test("filters only reach a row's own columns", () => {
    for (const type of Object.values(schema.getTypeMap())) {
      if (!isInputObjectType(type) || !type.name.endsWith("Filter")) continue;

      for (const field of Object.values(type.getFields())) {
        const target = getNamedType(field.type).name;

        // A relation filter names another table's filter type
        if (["and", "or", "not"].includes(field.name)) continue;
        expect(TENANT_TYPES.has(target.replace(/(ToMany)?Filter$/, ""))).toBe(
          false,
        );
        expect(target).not.toMatch(/ToMany/);
        expect(field.name).not.toMatch(/Exist$/);
      }
    }
  });
});

describe("committed schema artifacts", () => {
  test("the executable schema the server serves matches the committed SDL", () => {
    expect(printSchema(executableSchema)).toBe(readFileSync(SDL_PATH, "utf8"));
  });

  test("the committed SDL matches a fresh build from the migrated database", async () => {
    const { schema: built, resolvedPreset } = await makeSchema(graphilePreset);

    try {
      expect(printSchema(built)).toBe(readFileSync(SDL_PATH, "utf8"));
    } finally {
      await Promise.all(
        (resolvedPreset.pgServices ?? []).map((service) => service.release?.()),
      );
    }
  });
});
