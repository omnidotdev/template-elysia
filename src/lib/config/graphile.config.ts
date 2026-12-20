import { PgSimplifyInflectionPreset } from "@graphile/simplify-inflection";
import {
  NoRelationFiltersPlugin,
  PrimaryKeyMutationsOnlyPlugin,
} from "@omnidotdev/providers/graphql";
import { makePgService } from "postgraphile/adaptors/pg";
import { PostGraphileAmberPreset } from "postgraphile/presets/amber";
import { PostGraphileConnectionFilterPreset } from "postgraphile-plugin-connection-filter";

import TenantScopePlugin, {
  RemoveQueryNodePlugin,
  TenancyTagsPlugin,
} from "lib/graphql/plugins/tenantScope.plugin";
import { DATABASE_URL, isDevEnv } from "./env.config";

/**
 * Graphile preset.
 */
const graphilePreset: GraphileConfig.Preset = {
  extends: [
    PostGraphileAmberPreset,
    PgSimplifyInflectionPreset,
    PostGraphileConnectionFilterPreset,
  ],
  plugins: [
    // Remove writes that cannot be tenant scoped and freeze tenant keys
    TenancyTagsPlugin,
    // Writes only by primary key or node id, the variants the scope checks
    PrimaryKeyMutationsOnlyPlugin,
    // Scope every read and write to the caller and their org memberships
    TenantScopePlugin,
    // Root `node(id)` reads any row by global id, outside the scope
    RemoveQueryNodePlugin,
    // Relation filters run unscoped subqueries into other tenants' rows
    NoRelationFiltersPlugin,
  ],
  pgServices: [makePgService({ connectionString: DATABASE_URL })],
  grafast: { explain: isDevEnv },
};

export default graphilePreset;
