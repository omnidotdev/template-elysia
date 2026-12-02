import { describe, expect, it } from "bun:test";

import { DEFAULT_MAX_COST, resolveMaxCost } from "./armor.plugin";

/**
 * A fragment fan-out: few tokens, but each level spreads the next four times,
 * so its real (flattened) cost is about 24000
 */
const FAN_OUT_QUERY = [
  "query FanOut { ...B1 }",
  ...[1, 2, 3, 4, 5].map(
    (i) => `fragment B${i} on Query { ${`...B${i + 1} `.repeat(4)}}`,
  ),
  "fragment B6 on Query { __typename }",
].join("\n");

/**
 * Validate a query against the shipped armor plugin in a fresh process, so
 * `env.config` reads the given cost limit env value (it freezes env at import).
 * Returns the validation error messages
 */
const errorsWithEnv = (maxCost: string | undefined, query: string) => {
  const script = `
    import { buildSchema, parse, validate } from "graphql";
    import armorPlugin from "./src/lib/graphql/plugins/armor.plugin.ts";

    const rules = [];
    for (const plugin of armorPlugin)
      plugin.onValidate?.({ addValidationRule: (rule) => rules.push(rule) });

    const schema = buildSchema("type Node { a: String child: Node } type Query { node: Node }");
    let messages;
    try {
      messages = validate(schema, parse(process.env.QUERY), rules).map((e) => e.message);
    } catch (error) {
      messages = [error.message];
    }
    console.log(JSON.stringify(messages));
  `;

  const env: Record<string, string | undefined> = {
    ...process.env,
    QUERY: query,
    GRAPHQL_MAX_COMPLEXITY_COST: maxCost,
  };
  if (maxCost === undefined) delete env.GRAPHQL_MAX_COMPLEXITY_COST;

  // --no-env-file keeps a local .env from setting the var behind the test
  const result = Bun.spawnSync(
    [process.execPath, "--no-env-file", "-e", script],
    { cwd: `${import.meta.dir}/../../../..`, env },
  );

  if (result.exitCode !== 0) throw new Error(result.stderr.toString());

  const lines = result.stdout.toString().trim().split("\n");

  return JSON.parse(lines[lines.length - 1] ?? "[]") as string[];
};

describe("resolveMaxCost", () => {
  it("falls back to the default for an unset or malformed value", () => {
    for (const raw of [undefined, "", "abc", "0", "-5", "Infinity"])
      expect(resolveMaxCost(raw)).toBe(DEFAULT_MAX_COST);
  });

  it("uses a configured positive limit", () => {
    expect(resolveMaxCost("2500")).toBe(2500);
  });
});

describe("armor cost limit", () => {
  it("still refuses an over-limit query when the env var is unset", () => {
    const errors = errorsWithEnv(undefined, FAN_OUT_QUERY);

    expect(errors.some((m) => m.includes("Query Cost limit"))).toBe(true);
  });

  it("accepts an ordinary query when the env var is unset", () => {
    expect(errorsWithEnv(undefined, "{ node { a child { a } } }")).toEqual([]);
  });

  it("honors a configured limit", () => {
    expect(errorsWithEnv("50000", FAN_OUT_QUERY)).toEqual([]);
  });
});
