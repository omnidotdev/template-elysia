/**
 * Tenant scope plugin.
 *
 * Scopes PostGraphile's generated CRUD to the caller (the verified claims on
 * the access token, see lib/authz/tenancy) at the application layer, with no
 * Postgres RLS:
 *
 * - Reads: every root field and every list relation that reads a table gets a
 *   `WHERE` on its underlying select limiting rows to the caller's own (user
 *   rows, posts) or to the caller's organizations (workspaces). A caller with
 *   no memberships reads no org-owned rows
 * - Writes: every generated create/update/delete resolves the owner of its
 *   target (or a create's parent or author) and refuses the mutation unless
 *   the caller owns it or is a member of the owning organization, holds the
 *   admin role where one is needed, and Warden does not deny it. The check is
 *   a side effect planned before the mutation, so a refusal stops the write
 *
 * Writes that cannot be scoped this way are removed from the schema instead
 * (see `TenancyTagsPlugin`): users are created at sign-in and never written
 * through GraphQL. No update may change a row's id, tenant, parent, or author.
 *
 * A new table must be registered here (reads, relations, mutations, frozen
 * columns) and its owner in lib/authz/tenancy; the schema surface test fails
 * until it is
 */

import { deletedIdentitySmartTags } from "@omnidotdev/providers/deleted-identity";
import { EXPORTABLE } from "graphile-export";
import { TYPES, listOfCodec } from "postgraphile/@dataplan/pg";
import { context, lambda, sideEffect } from "postgraphile/grafast";
import { makeJSONPgSmartTagsPlugin, wrapPlans } from "postgraphile/utils";

import {
  authorizeMutation,
  observerIdsOf,
  organizationIdsOf,
} from "lib/authz/tenancy";

import type { MutationRule, TenantTable } from "lib/authz/tenancy";
import type { PgSelectStep } from "postgraphile/@dataplan/pg";
import type { PlanWrapperFn } from "postgraphile/utils";

/**
 * How a read is scoped:
 * - `self`: user rows, the caller's own only
 * - `author`: rows with an `author_id`, the caller's own only
 * - `organizationColumn`: rows with an `organization_id`, the caller's
 *   organizations only
 */
type ReadScope = "self" | "author" | "organizationColumn";

/**
 * The select a read field's plan runs on: a single row exposes it through
 * `getClassStep()`, a connection through `getSubplan()`. Throws on any other
 * shape, so a field that cannot be scoped fails loudly instead of reading
 * every tenant's rows
 */
const pgSelectOf = EXPORTABLE(
  () =>
    (plan: unknown): PgSelectStep => {
      const step = plan as {
        getClassStep?: () => PgSelectStep;
        getSubplan?: () => PgSelectStep;
      };

      if (typeof step?.getClassStep === "function") return step.getClassStep();
      if (typeof step?.getSubplan === "function") return step.getSubplan();

      throw new Error("Tenant scope: read field has no select to scope");
    },
  [],
);

/** Wrap a read field so it only returns rows in the caller's scope */
const scopedRead = (scope: ReadScope): PlanWrapperFn =>
  EXPORTABLE(
    (
      TYPES,
      context,
      lambda,
      listOfCodec,
      observerIdsOf,
      organizationIdsOf,
      pgSelectOf,
      scope,
    ): PlanWrapperFn =>
      (plan) => {
        const $plan = plan();
        const $select = pgSelectOf($plan);
        const byOrganization = scope === "organizationColumn";
        const $ids = byOrganization
          ? lambda(context().get("organizations"), organizationIdsOf, true)
          : lambda(context().get("observer"), observerIdsOf, true);
        // `workspace.organization_id` is text (Gatekeeper org ids are not
        // foreign keys here); user ids are UUIDs
        const ids = $select.placeholder(
          $ids,
          listOfCodec(byOrganization ? TYPES.text : TYPES.uuid),
        );

        $select.where(({ sql }) => {
          const row = $select.alias;

          switch (scope) {
            case "self":
              return sql`${row}.id = ANY (${ids})`;
            case "author":
              return sql`${row}.author_id = ANY (${ids})`;
            case "organizationColumn":
              return sql`${row}.organization_id = ANY (${ids})`;
            default:
              // Unknown scope: match nothing rather than everything
              return sql`false`;
          }
        });

        return $plan;
      },
    [
      TYPES,
      context,
      lambda,
      listOfCodec,
      observerIdsOf,
      organizationIdsOf,
      pgSelectOf,
      scope,
    ],
  );

/** Wrap a generated mutation so it only runs once `rule` authorizes it */
const authorizedMutation = (rule: MutationRule): PlanWrapperFn =>
  EXPORTABLE(
    (authorizeMutation, context, rule, sideEffect): PlanWrapperFn =>
      (plan, _, fieldArgs) => {
        const $input = fieldArgs.getRaw("input");
        const $observer = context().get("observer");
        const $organizations = context().get("organizations");

        sideEffect(
          [$input, $observer, $organizations],
          ([input, observer, organizations]) =>
            authorizeMutation(rule, input, observer, organizations),
        );

        return plan();
      },
    [authorizeMutation, context, rule, sideEffect],
  );

/**
 * Root read fields, by scope. Every table-backed root field must be listed
 * (the schema surface test enforces it)
 */
const ROOT_READS: Record<ReadScope, readonly string[]> = {
  self: ["users", "user", "userById", "userByIdentityProviderId"],
  author: ["posts", "post", "postById"],
  organizationColumn: ["workspaces", "workspace", "workspaceById"],
};

/**
 * List relations into scoped tables. A relation from a row the caller can
 * already see usually stays in that row's scope, but each is scoped regardless
 * so a relation from a row spanning tenants (a user in several organizations)
 * can never leak
 */
const RELATION_READS: Record<string, Record<string, ReadScope>> = {
  User: { authoredPosts: "author" },
};

/** Update and delete mutations of a table, by primary key and by node id */
const rowMutations = (
  table: TenantTable,
  typeName: string,
  admin: boolean,
): Record<string, MutationRule> => {
  const byRowId: MutationRule = {
    table,
    keyPath: ["rowId"],
    keyKind: "rowId",
    admin,
  };
  const byNodeId: MutationRule = {
    table,
    keyPath: ["id"],
    keyKind: "nodeId",
    typeName,
    admin,
  };

  return {
    [`update${typeName}`]: byRowId,
    [`update${typeName}ById`]: byNodeId,
    [`delete${typeName}`]: byRowId,
    [`delete${typeName}ById`]: byNodeId,
  };
};

/**
 * Every generated mutation and the rule that authorizes it. Workspaces are
 * organization configuration (owner or admin); posts belong to their author
 * alone
 */
const MUTATIONS: Record<string, MutationRule> = {
  createWorkspace: {
    table: "organization",
    keyPath: ["workspace", "organizationId"],
    keyKind: "rowId",
    admin: true,
  },
  ...rowMutations("workspace", "Workspace", true),
  // A post is always authored by its creator
  createPost: {
    table: "user",
    keyPath: ["post", "authorId"],
    keyKind: "rowId",
    admin: false,
  },
  ...rowMutations("post", "Post", false),
};

const buildRules = () => {
  const rules: Record<string, Record<string, PlanWrapperFn>> = {
    Query: {},
    Mutation: {},
  };

  for (const [scope, fields] of Object.entries(ROOT_READS)) {
    for (const field of fields)
      rules.Query![field] = scopedRead(scope as ReadScope);
  }

  for (const [type, fields] of Object.entries(RELATION_READS)) {
    rules[type] ??= {};
    for (const [field, scope] of Object.entries(fields))
      rules[type]![field] = scopedRead(scope);
  }

  for (const [field, rule] of Object.entries(MUTATIONS))
    rules.Mutation![field] = authorizedMutation(rule);

  return rules;
};

const rules = buildRules();

/** Fields the tenant scope wraps, for the schema surface test */
export const TENANT_SCOPED_FIELDS = Object.fromEntries(
  Object.entries(rules).map(([type, fields]) => [
    type,
    new Set(Object.keys(fields)),
  ]),
) as Record<string, Set<string>>;

const TenantScopePlugin = wrapPlans(rules);

export default TenantScopePlugin;

/**
 * Remove generated writes that cannot be tenant scoped, and freeze the columns
 * that tie a row to its tenant. Without the attribute tags an update's `patch`
 * could move a row into another organization (or reassign its author) after
 * the check passed against its current one
 */
export const TenancyTagsPlugin = makeJSONPgSmartTagsPlugin({
  version: 1,
  config: {
    class: {
      // Created and refreshed from the access token at sign-in
      "public.user": { tags: { behavior: "-insert -update -delete" } },
      // Internal only, never in the schema: a generated delete would let a
      // deleted account sign in and be created again
      ...deletedIdentitySmartTags.class,
      "public.workspace": {
        attribute: {
          id: { tags: { behavior: "-update" } },
          organization_id: { tags: { behavior: "-update" } },
        },
      },
      "public.post": {
        attribute: {
          id: { tags: { behavior: "-update" } },
          author_id: { tags: { behavior: "-update" } },
        },
      },
    },
  },
});

/**
 * Turn off filtering by relations (`filter: { authoredPosts: { ... } }`). A
 * relation filter runs its own unscoped subquery, so from a row in the
 * caller's scope it could test rows outside it. This release of the connection
 * filter plugin ignores its `connectionFilterRelations` option, so the
 * behavior is removed here. Filters on a row's own columns are unaffected
 */
export const NoRelationFiltersPlugin: GraphileConfig.Plugin = {
  name: "NoRelationFiltersPlugin",
  version: "1.0.0",
  schema: {
    entityBehavior: {
      pgCodecRelation: {
        // An override applies after every inferred behavior, including the
        // `filterBy` the connection filter plugin adds to each relation
        override: {
          provides: ["NoRelationFiltersPlugin"],
          callback: (behavior) => [behavior, "-filterBy"],
        },
      },
    },
  },
};

/**
 * Drop the Relay root `node(id)` lookup: it reads any row of any table by
 * global id, outside the per-field tenant scope
 */
export const RemoveQueryNodePlugin: GraphileConfig.Plugin = {
  name: "RemoveQueryNodePlugin",
  version: "1.0.0",
  schema: {
    hooks: {
      GraphQLObjectType_fields(fields, _build, ctx) {
        if (ctx.Self.name !== "Query") return fields;

        const { node: _node, ...rest } = fields as Record<string, unknown>;

        return rest as typeof fields;
      },
    },
  },
};
