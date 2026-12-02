import { EnvelopArmor } from "@escape.tech/graphql-armor";

import { GRAPHQL_MAX_COMPLEXITY_COST, isProdEnv } from "lib/config/env.config";

/**
 * Query cost limit used when GRAPHQL_MAX_COMPLEXITY_COST is unset or malformed.
 * An unset or non-numeric value must never disable the limit (`+undefined` is
 * NaN, and graphql-armor accepts every query under a NaN ceiling), so the
 * limit fails closed to this value. Size it to the API's most expensive real
 * operation with headroom
 */
export const DEFAULT_MAX_COST = 1000;

/**
 * Resolve the cost limit from the raw env value, falling back to the default
 * for an unset, non-numeric, or non-positive value
 */
export const resolveMaxCost = (raw: string | undefined): number => {
  const parsed = raw ? Number(raw) : Number.NaN;

  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_COST;
};

/**
 * GraphQL Armor security plugin.
 * @see https://github.com/escape-technologies/graphql-armor
 */
const armor = new EnvelopArmor({
  // https://escape.tech/graphql-armor/docs/plugins/block-field-suggestions
  blockFieldSuggestion: {
    enabled: isProdEnv,
  },
  // https://escape.tech/graphql-armor/docs/plugins/max-depth
  maxDepth: {
    enabled: true,
    n: 10,
    // Measure depth through fragment spreads to the fields they select.
    // Unflattened, every spread counts as one extra nesting level, so a query
    // written with fragments (the codegen norm) reads deeper than the identical
    // query inlined, which protects nothing since inlining sidesteps it
    flattenFragments: true,
  },
  // https://escape.tech/graphql-armor/docs/plugins/cost-limit
  costLimit: {
    enabled: true,
    maxCost: resolveMaxCost(GRAPHQL_MAX_COMPLEXITY_COST),
    objectCost: 2,
    scalarCost: 1,
    depthCostFactor: 1.5,
    // Price a fragment spread as the fields it selects, at the depth they sit.
    // Unflattened, every spread costs 1.5x more than the identical selection
    // inlined, a surcharge that protects nothing since inlining sidesteps it
    flattenFragments: true,
    ignoreIntrospection: true,
  },
});

const { plugins: armorPlugin } = armor.protect();

export default armorPlugin;
