import {
  index,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

import { generateDefaultDate, generateDefaultId } from "lib/db/util";

import type { InferInsertModel, InferSelectModel } from "drizzle-orm";

/**
 * Workspace table: a product's record of a Gatekeeper organization, read by
 * the caller's organization claims (see `TenantScopePlugin`).
 *
 * Migration 0001 creates it; it is declared here so `bun db:generate` keeps it
 * instead of dropping it
 */
export const workspaceTable = pgTable(
  "workspace",
  {
    id: generateDefaultId(),
    organizationId: text().notNull(),
    name: text().notNull(),
    slug: text().notNull(),
    createdAt: generateDefaultDate(),
    updatedAt: generateDefaultDate(),
    deletedAt: timestamp({ mode: "string" }),
    deletionReason: text(),
  },
  (table) => [
    uniqueIndex().on(table.id),
    uniqueIndex("workspace_org_slug_idx").on(table.organizationId, table.slug),
    index("workspace_org_idx").on(table.organizationId),
  ],
);

export type InsertWorkspace = InferInsertModel<typeof workspaceTable>;
export type SelectWorkspace = InferSelectModel<typeof workspaceTable>;
