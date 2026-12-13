import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { OMNI_CLAIMS_NAMESPACE } from "@omnidotdev/providers";
import { HttpResponse, http } from "msw";
import { mswServer, wardenDenials } from "test/setup/mswServer";
import { resetDatabase } from "test/setup/resetDatabase";
import { makeYogaServer } from "test/util/server";

import { AUTH_BASE_URL } from "lib/config/env.config";
import { postTable, userTable } from "lib/db/schema";

/**
 * Tenant isolation through the full request chain: the real executable
 * schema, the authentication and organizations plugins, and Postgres. Callers
 * are told apart by opaque access tokens whose userinfo carries their
 * org-membership claims
 */

const ORG_A = "0a000000-0000-4000-8000-00000000000a";
const ORG_B = "0b000000-0000-4000-8000-00000000000b";
const ORG_W = "0c000000-0000-4000-8000-00000000000c";

const WS_A = "1a000000-0000-4000-8000-00000000000a";
const WS_B = "1b000000-0000-4000-8000-00000000000b";
const WS_W = "1c000000-0000-4000-8000-00000000000c";

const POST_ALICE = "2a000000-0000-4000-8000-00000000000a";
const POST_BOB = "2b000000-0000-4000-8000-00000000000b";

const MISSING = "1f000000-0000-4000-8000-00000000000f";

type Role = "owner" | "admin" | "member";

/** A caller: its IDP subject, local user id, and org memberships */
interface Persona {
  token: string;
  sub: string;
  userId: string;
  orgs: { id: string; slug: string; roles: Role[] }[];
}

const persona = (
  name: string,
  n: number,
  orgs: Persona["orgs"] = [],
): Persona => ({
  token: `${name}-token`,
  sub: `9${n}000000-0000-4000-8000-0000000000${n}0`,
  userId: `8${n}000000-0000-4000-8000-0000000000${n}0`,
  orgs,
});

// Owner of A
const alice = persona("alice", 1, [{ id: ORG_A, slug: "acme", roles: ["owner"] }]);
// Admin of B
const bob = persona("bob", 2, [{ id: ORG_B, slug: "bravo", roles: ["admin"] }]);
// Member of A
const carol = persona("carol", 3, [
  { id: ORG_A, slug: "acme", roles: ["member"] },
]);
// Signed in, no workspaces
const dave = persona("dave", 4);
// Owners of W, for the Warden layer (one per test: Warden answers are cached)
const frank = persona("frank", 6, [
  { id: ORG_W, slug: "wren", roles: ["owner"] },
]);
const gina = persona("gina", 7, [{ id: ORG_W, slug: "wren", roles: ["owner"] }]);

const PERSONAS = [alice, bob, carol, dave, frank, gina];

/** Userinfo for each persona's token */
const userinfo = http.get(`${AUTH_BASE_URL}/oauth2/userinfo`, ({ request }) => {
  const token = request.headers.get("authorization")?.slice("Bearer ".length);
  const caller = PERSONAS.find((p) => p.token === token);

  if (!caller)
    return HttpResponse.json({ error: "invalid_token" }, { status: 401 });

  return HttpResponse.json({
    sub: caller.sub,
    email: `${caller.token}@example.com`,
    [OMNI_CLAIMS_NAMESPACE]: caller.orgs.map((org) => ({
      ...org,
      name: org.slug.toUpperCase(),
      type: "team",
      teams: [],
    })),
  });
});

const yoga = makeYogaServer();

interface GraphQLBody {
  data?: Record<string, unknown> | null;
  errors?: { message: string; extensions?: { code?: string } }[];
}

/** Run an operation as `caller` (anonymously when null) */
const run = async (
  caller: Persona | null,
  query: string,
  variables?: Record<string, unknown>,
) => {
  const res = await yoga.fetch("http://test/graphql", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(caller && { authorization: `Bearer ${caller.token}` }),
    },
    body: JSON.stringify({ query, variables }),
  });

  return { status: res.status, body: (await res.json()) as GraphQLBody };
};

/** Error codes of a response, in order */
const codes = (body: GraphQLBody) =>
  (body.errors ?? []).map((e) => e.extensions?.code ?? e.message);

/** Relay global id of a row */
const nodeId = (typeName: string, rowId: string) =>
  Buffer.from(JSON.stringify([typeName, rowId])).toString("base64");

const TABLES = ["user", "workspace", "post"] as const;

/** Every row, minus the touch timestamp sign-in refreshes */
const snapshot = async () => {
  const { pool } = globalThis.__TEST_DATABASE__;
  const tables: Record<string, unknown[]> = {};

  for (const table of TABLES) {
    const { rows } = await pool.query(`SELECT * FROM "${table}" ORDER BY id`);
    tables[table] = rows.map(({ updated_at: _, ...row }) => row);
  }

  return tables;
};

beforeEach(async () => {
  const { db, pool } = globalThis.__TEST_DATABASE__;

  await resetDatabase(db);
  wardenDenials.clear();
  delete process.env.WARDEN_ENFORCE;
  mswServer.use(userinfo);

  await db
    .insert(userTable)
    .values(PERSONAS.map((p) => ({ id: p.userId, identityProviderId: p.sub })));
  await pool.query(
    `INSERT INTO workspace (id, organization_id, name, slug) VALUES
      ($1, $2, 'A', 'a'), ($3, $4, 'B', 'b'), ($5, $6, 'W', 'w')`,
    [WS_A, ORG_A, WS_B, ORG_B, WS_W, ORG_W],
  );
  await db.insert(postTable).values([
    { id: POST_ALICE, authorId: alice.userId, title: "Alice's" },
    { id: POST_BOB, authorId: bob.userId, title: "Bob's" },
  ]);
});

afterEach(() => {
  mswServer.resetHandlers();
  wardenDenials.clear();
  delete process.env.WARDEN_ENFORCE;
});

/**
 * Every generated write, aimed at Alice and organization A. Writes the schema
 * no longer exposes are included: they must stay refused, whatever refuses
 * them
 */
const WRITES_ON_A: [string, string][] = [
  [
    "createUser",
    `mutation { createUser(input: { user: { identityProviderId: "${MISSING}" } }) { clientMutationId } }`,
  ],
  [
    "updateUser",
    `mutation { updateUser(input: { rowId: "${alice.userId}", patch: { identityProviderId: "${MISSING}" } }) { clientMutationId } }`,
  ],
  [
    "updateUserById",
    `mutation { updateUserById(input: { id: "${nodeId("User", alice.userId)}", patch: { identityProviderId: "${MISSING}" } }) { clientMutationId } }`,
  ],
  [
    "updateUserByIdentityProviderId",
    `mutation { updateUserByIdentityProviderId(input: { identityProviderId: "${alice.sub}", patch: { identityProviderId: "${MISSING}" } }) { clientMutationId } }`,
  ],
  [
    "deleteUser",
    `mutation { deleteUser(input: { rowId: "${alice.userId}" }) { clientMutationId } }`,
  ],
  [
    "deleteUserById",
    `mutation { deleteUserById(input: { id: "${nodeId("User", alice.userId)}" }) { clientMutationId } }`,
  ],
  [
    "deleteUserByIdentityProviderId",
    `mutation { deleteUserByIdentityProviderId(input: { identityProviderId: "${alice.sub}" }) { clientMutationId } }`,
  ],
  [
    "createWorkspace",
    `mutation { createWorkspace(input: { workspace: { organizationId: "${ORG_A}", name: "X", slug: "x" } }) { clientMutationId } }`,
  ],
  [
    "updateWorkspace",
    `mutation { updateWorkspace(input: { rowId: "${WS_A}", patch: { name: "pwned" } }) { clientMutationId } }`,
  ],
  [
    "updateWorkspaceById",
    `mutation { updateWorkspaceById(input: { id: "${nodeId("Workspace", WS_A)}", patch: { name: "pwned" } }) { clientMutationId } }`,
  ],
  [
    "deleteWorkspace",
    `mutation { deleteWorkspace(input: { rowId: "${WS_A}" }) { clientMutationId } }`,
  ],
  [
    "deleteWorkspaceById",
    `mutation { deleteWorkspaceById(input: { id: "${nodeId("Workspace", WS_A)}" }) { clientMutationId } }`,
  ],
  [
    "createPost",
    `mutation { createPost(input: { post: { authorId: "${alice.userId}", title: "X" } }) { clientMutationId } }`,
  ],
  [
    "updatePost",
    `mutation { updatePost(input: { rowId: "${POST_ALICE}", patch: { title: "pwned" } }) { clientMutationId } }`,
  ],
  [
    "updatePostById",
    `mutation { updatePostById(input: { id: "${nodeId("Post", POST_ALICE)}", patch: { title: "pwned" } }) { clientMutationId } }`,
  ],
  [
    "deletePost",
    `mutation { deletePost(input: { rowId: "${POST_ALICE}" }) { clientMutationId } }`,
  ],
  [
    "deletePostById",
    `mutation { deletePostById(input: { id: "${nodeId("Post", POST_ALICE)}" }) { clientMutationId } }`,
  ],
];

describe("anonymous callers", () => {
  test.each(WRITES_ON_A)("%s is refused", async (_name, mutation) => {
    const before = await snapshot();
    const { body } = await run(null, mutation);

    expect(body.errors?.length).toBeGreaterThan(0);
    expect(body.data ?? null).toBeNull();
    expect(await snapshot()).toEqual(before);
  });

  test("exposed writes are refused as unauthenticated", async () => {
    for (const [name, mutation] of WRITES_ON_A) {
      if (!/^(create|update|delete)(Workspace|Post)/.test(name)) continue;

      expect((await run(null, mutation)).status).toBe(401);
    }
  });

  test("reads are refused", async () => {
    const { status, body } = await run(
      null,
      "{ users { nodes { rowId } } posts { nodes { rowId } } workspaces { nodes { rowId } } }",
    );

    expect(status).toBe(401);
    expect(body.data ?? null).toBeNull();
  });

  test("an invalid token is refused", async () => {
    const { status } = await run(
      { ...dave, token: "not-a-real-token" },
      "{ workspaces { nodes { rowId } } }",
    );

    expect(status).toBe(401);
  });
});

describe("another tenant's writes", () => {
  test.each(WRITES_ON_A)("%s is refused for Bob", async (_name, mutation) => {
    const before = await snapshot();
    const { body } = await run(bob, mutation);

    expect(body.errors?.length).toBeGreaterThan(0);
    expect(await snapshot()).toEqual(before);
  });

  test.each(WRITES_ON_A)(
    "%s is refused for a caller with no workspaces",
    async (_name, mutation) => {
      const before = await snapshot();
      const { body } = await run(dave, mutation);

      expect(body.errors?.length).toBeGreaterThan(0);
      expect(await snapshot()).toEqual(before);
    },
  );

  test("keys passed as variables are checked the same way", async () => {
    const before = await snapshot();
    const whole = await run(
      bob,
      "mutation ($input: UpdateWorkspaceInput!) { updateWorkspace(input: $input) { clientMutationId } }",
      { input: { rowId: WS_A, patch: { name: "pwned" } } },
    );
    const nested = await run(
      bob,
      'mutation ($id: UUID!) { createPost(input: { post: { authorId: $id, title: "X" } }) { clientMutationId } }',
      { id: alice.userId },
    );

    expect(codes(whole.body)).toEqual(["NOT_FOUND"]);
    expect(codes(nested.body)).toEqual(["NOT_FOUND"]);
    expect(await snapshot()).toEqual(before);
  });

  test("refusals never confirm another tenant's rows exist", async () => {
    const workspace = await run(
      bob,
      `mutation { updateWorkspace(input: { rowId: "${WS_A}", patch: { name: "x" } }) { clientMutationId } }`,
    );
    const missingWorkspace = await run(
      bob,
      `mutation { updateWorkspace(input: { rowId: "${MISSING}", patch: { name: "x" } }) { clientMutationId } }`,
    );
    const post = await run(
      bob,
      `mutation { deletePost(input: { rowId: "${POST_ALICE}" }) { clientMutationId } }`,
    );
    const missingPost = await run(
      bob,
      `mutation { deletePost(input: { rowId: "${MISSING}" }) { clientMutationId } }`,
    );

    expect(codes(workspace.body)).toEqual(["NOT_FOUND"]);
    expect(codes(missingWorkspace.body)).toEqual(["NOT_FOUND"]);
    expect(codes(post.body)).toEqual(["NOT_FOUND"]);
    expect(codes(missingPost.body)).toEqual(["NOT_FOUND"]);
  });
});

describe("another tenant's reads", () => {
  test("root lists return only the caller's rows", async () => {
    const { body } = await run(
      bob,
      `{
        users { nodes { rowId } }
        posts { nodes { rowId } }
        workspaces { nodes { rowId } }
      }`,
    );

    expect(body.errors).toBeUndefined();
    expect(body.data).toEqual({
      users: { nodes: [{ rowId: bob.userId }] },
      posts: { nodes: [{ rowId: POST_BOB }] },
      workspaces: { nodes: [{ rowId: WS_B }] },
    });
  });

  test("single rows of another tenant read as missing", async () => {
    const { body } = await run(
      bob,
      `{
        user(rowId: "${alice.userId}") { rowId }
        userById(id: "${nodeId("User", alice.userId)}") { rowId }
        userByIdentityProviderId(identityProviderId: "${alice.sub}") { rowId }
        post(rowId: "${POST_ALICE}") { rowId }
        postById(id: "${nodeId("Post", POST_ALICE)}") { rowId }
        workspace(rowId: "${WS_A}") { rowId }
        workspaceById(id: "${nodeId("Workspace", WS_A)}") { rowId }
      }`,
    );

    expect(body.errors).toBeUndefined();
    expect(Object.values(body.data ?? {}).every((v) => v === null)).toBe(true);
  });

  test("a caller's own user row lists only their own posts", async () => {
    const { body } = await run(
      bob,
      "{ users { nodes { authoredPosts { nodes { rowId author { rowId } } } } } }",
    );

    expect(body.errors).toBeUndefined();
    expect(body.data).toEqual({
      users: {
        nodes: [
          {
            authoredPosts: {
              nodes: [{ rowId: POST_BOB, author: { rowId: bob.userId } }],
            },
          },
        ],
      },
    });
  });

  test("there is no root lookup by global id", async () => {
    const { body } = await run(
      bob,
      `{ node(id: "${nodeId("Workspace", WS_A)}") { id } }`,
    );

    expect(body.errors?.length).toBeGreaterThan(0);
    expect(body.data ?? null).toBeNull();
  });

  test("filters cannot probe another user's posts", async () => {
    const { body } = await run(
      bob,
      `{ users(filter: { authoredPosts: { some: { rowId: { equalTo: "${POST_ALICE}" } } } }) { totalCount } }`,
    );

    expect(body.errors?.length).toBeGreaterThan(0);
  });
});

describe("tenant, parent, and author keys", () => {
  const moves: [string, string][] = [
    [
      "a workspace to another organization",
      `mutation { updateWorkspace(input: { rowId: "${WS_A}", patch: { organizationId: "${ORG_B}" } }) { clientMutationId } }`,
    ],
    [
      "a workspace's id",
      `mutation { updateWorkspace(input: { rowId: "${WS_A}", patch: { rowId: "${MISSING}" } }) { clientMutationId } }`,
    ],
    [
      "a post to another author",
      `mutation { updatePost(input: { rowId: "${POST_ALICE}", patch: { authorId: "${bob.userId}" } }) { clientMutationId } }`,
    ],
    [
      "a post's id",
      `mutation { updatePost(input: { rowId: "${POST_ALICE}", patch: { rowId: "${MISSING}" } }) { clientMutationId } }`,
    ],
  ];

  test.each(moves)("an owner cannot move %s", async (_name, mutation) => {
    const before = await snapshot();
    const { body } = await run(alice, mutation);

    expect(body.errors?.length).toBeGreaterThan(0);
    expect(await snapshot()).toEqual(before);
  });
});

describe("same-tenant writes", () => {
  test("an owner manages their organization's workspaces", async () => {
    const created = await run(
      alice,
      `mutation {
        createWorkspace(input: { workspace: { organizationId: "${ORG_A}", name: "New", slug: "new" } }) {
          workspace { rowId organizationId }
        }
      }`,
    );

    expect(created.body.errors).toBeUndefined();

    const workspace = (
      created.body.data?.createWorkspace as {
        workspace: { rowId: string; organizationId: string };
      }
    ).workspace;

    expect(workspace.organizationId).toBe(ORG_A);

    const steps = await run(
      alice,
      `mutation {
        updateWorkspace(input: { rowId: "${workspace.rowId}", patch: { name: "Renamed" } }) { workspace { name } }
        updateWorkspaceById(input: { id: "${nodeId("Workspace", workspace.rowId)}", patch: { slug: "renamed" } }) { workspace { slug } }
      }`,
    );

    expect(steps.body.errors).toBeUndefined();
    expect(steps.body.data).toEqual({
      updateWorkspace: { workspace: { name: "Renamed" } },
      updateWorkspaceById: { workspace: { slug: "renamed" } },
    });

    const removed = await run(
      alice,
      `mutation { deleteWorkspaceById(input: { id: "${nodeId("Workspace", workspace.rowId)}" }) { clientMutationId } }`,
    );

    expect(removed.body.errors).toBeUndefined();

    const { pool } = globalThis.__TEST_DATABASE__;
    const { rowCount } = await pool.query(
      "SELECT 1 FROM workspace WHERE id = $1",
      [workspace.rowId],
    );

    expect(rowCount).toBe(0);
  });

  test("a member cannot administer the organization's workspaces", async () => {
    const before = await snapshot();
    const attempts = [
      `mutation { createWorkspace(input: { workspace: { organizationId: "${ORG_A}", name: "X", slug: "x" } }) { clientMutationId } }`,
      `mutation { updateWorkspace(input: { rowId: "${WS_A}", patch: { name: "X" } }) { clientMutationId } }`,
      `mutation { deleteWorkspace(input: { rowId: "${WS_A}" }) { clientMutationId } }`,
    ];

    for (const mutation of attempts)
      expect(codes((await run(carol, mutation)).body)).toEqual(["FORBIDDEN"]);

    expect(await snapshot()).toEqual(before);
  });

  test("a member reads their organization's workspaces", async () => {
    const { body } = await run(carol, "{ workspaces { nodes { rowId } } }");

    expect(body.errors).toBeUndefined();
    expect(body.data).toEqual({ workspaces: { nodes: [{ rowId: WS_A }] } });
  });

  test("an author manages their own posts", async () => {
    const created = await run(
      carol,
      `mutation { createPost(input: { post: { authorId: "${carol.userId}", title: "Carol's" } }) { post { rowId authorId } } }`,
    );

    expect(created.body.errors).toBeUndefined();

    const post = (
      created.body.data?.createPost as {
        post: { rowId: string; authorId: string };
      }
    ).post;

    expect(post.authorId).toBe(carol.userId);

    const steps = await run(
      carol,
      `mutation {
        updatePost(input: { rowId: "${post.rowId}", patch: { title: "Edited" } }) { post { title } }
        updatePostById(input: { id: "${nodeId("Post", post.rowId)}", patch: { description: "Notes" } }) { post { description } }
      }`,
    );

    expect(steps.body.errors).toBeUndefined();
    expect(steps.body.data).toEqual({
      updatePost: { post: { title: "Edited" } },
      updatePostById: { post: { description: "Notes" } },
    });

    const removed = await run(
      carol,
      `mutation { deletePost(input: { rowId: "${post.rowId}" }) { clientMutationId } }`,
    );

    expect(removed.body.errors).toBeUndefined();
  });

  test("a co-member cannot write or author posts as someone else", async () => {
    const before = await snapshot();
    const attempts = [
      `mutation { createPost(input: { post: { authorId: "${alice.userId}", title: "X" } }) { clientMutationId } }`,
      `mutation { updatePost(input: { rowId: "${POST_ALICE}", patch: { title: "X" } }) { clientMutationId } }`,
      `mutation { deletePost(input: { rowId: "${POST_ALICE}" }) { clientMutationId } }`,
    ];

    for (const mutation of attempts)
      expect(codes((await run(carol, mutation)).body)).toEqual(["NOT_FOUND"]);

    expect(await snapshot()).toEqual(before);
  });
});

describe("Warden", () => {
  const renameWorkspace = (caller: Persona) =>
    run(
      caller,
      `mutation { updateWorkspace(input: { rowId: "${WS_W}", patch: { name: "${caller.token}" } }) { clientMutationId } }`,
    );

  test("an enforced denial refuses a write the claims allow", async () => {
    process.env.WARDEN_ENFORCE = "true";
    wardenDenials.add(`user:${frank.sub}|admin|organization:${ORG_W}`);

    const before = await snapshot();

    expect(codes((await renameWorkspace(frank)).body)).toEqual(["FORBIDDEN"]);
    expect(await snapshot()).toEqual(before);
  });

  test("a denial in shadow mode is only logged", async () => {
    wardenDenials.add(`user:${gina.sub}|admin|organization:${ORG_W}`);

    expect((await renameWorkspace(gina)).body.errors).toBeUndefined();
  });
});
