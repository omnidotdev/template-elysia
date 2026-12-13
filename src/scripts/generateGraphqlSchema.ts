import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { EXPORTABLE, exportSchema } from "graphile-export";
import { printSchema } from "graphql";
import { makeSchema } from "postgraphile";
import { TYPES, listOfCodec } from "postgraphile/@dataplan/pg";
import { context, lambda, sideEffect } from "postgraphile/grafast";
import { replaceInFile } from "replace-in-file";

import {
  authorizeMutation,
  observerIdsOf,
  organizationIdsOf,
} from "lib/authz/tenancy";
import graphilePreset from "lib/config/graphile.config";

const CACHE_DIR = `${__dirname}/../../.cache`;
const HASH_FILE = `${CACHE_DIR}/schema-hash`;
const SRC_DIR = `${__dirname}/..`;

/**
 * Directories and files that affect the generated schema. Plugins and the
 * preset matter as well as the tables: their plan code (the tenant scope) is
 * serialized into the executable schema
 */
const SCHEMA_DEPENDENCY_DIRS = ["lib/db/schema", "lib/graphql/plugins"];
const SCHEMA_DEPENDENCY_FILES = [
  "lib/config/graphile.config.ts",
  "lib/authz/tenancy.ts",
];

/**
 * Compute hash of all files that affect schema generation.
 */
const computeSchemaHash = (): string => {
  const hash = createHash("sha256");

  const files = [
    ...SCHEMA_DEPENDENCY_DIRS.flatMap((dir) =>
      readdirSync(join(SRC_DIR, dir), { recursive: true })
        .filter((f): f is string => typeof f === "string" && f.endsWith(".ts"))
        .map((file) => join(dir, file)),
    ),
    ...SCHEMA_DEPENDENCY_FILES,
  ].sort();

  for (const file of files) {
    const content = readFileSync(join(SRC_DIR, file));
    hash.update(file);
    hash.update(content);
  }

  return hash.digest("hex");
};

/**
 * Check if schema has changed since last generation.
 */
const hasSchemaChanged = (): boolean => {
  if (!existsSync(HASH_FILE)) return true;

  const currentHash = computeSchemaHash();
  const storedHash = readFileSync(HASH_FILE, "utf-8").trim();

  return currentHash !== storedHash;
};

/**
 * Generate a GraphQL schema from a Postgres database.
 * @see https://postgraphile.org/postgraphile/next/exporting-schema
 */
const generateGraphqlSchema = async () => {
  // skip if schema unchanged
  if (!hasSchemaChanged()) {
    console.info("[graphql:generate] Schema unchanged, skipping generation");
    return;
  }

  const { schema } = await makeSchema(graphilePreset);

  const generatedDirectory = `${__dirname}/../generated/graphql`;
  const schemaFilePath = `${generatedDirectory}/schema.executable.ts`;

  // create artifacts directory if it doesn't exist
  if (!existsSync(generatedDirectory))
    mkdirSync(generatedDirectory, { recursive: true });

  await exportSchema(schema, schemaFilePath, {
    mode: "typeDefs",
    // Where the exported plan code imports the values its closures reference
    modules: {
      "graphile-export": { EXPORTABLE },
      "postgraphile/@dataplan/pg": { TYPES, listOfCodec },
      "postgraphile/grafast": { context, lambda, sideEffect },
      "lib/authz/tenancy": {
        authorizeMutation,
        observerIdsOf,
        organizationIdsOf,
      },
    },
  });

  await replaceInFile({
    files: schemaFilePath,
    from: /\/\* eslint-disable graphile-export\/[^*]*\*\//g,
    to: "// @ts-nocheck",
  });

  // emit SDL
  writeFileSync(`${generatedDirectory}/schema.graphql`, printSchema(schema));

  // save hash
  if (!existsSync(CACHE_DIR)) mkdirSync(CACHE_DIR, { recursive: true });
  writeFileSync(HASH_FILE, computeSchemaHash());

  console.info("[graphql:generate] Schema generated successfully");
};

await generateGraphqlSchema()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
