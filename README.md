# 🦊 Elysia Template

This is a template repository for a GraphQL-API-enhanced server powered by [Elysia](https://elysiajs.com).

## Features

- 🚀 **Modern Stack**: Built with [Bun](https://bun.sh), [Elysia](https://elysiajs.com), and TypeScript for fast development and runtime performance
- 🧩 **Powerful GraphQL API**:
  - Integration with [PostGraphile](https://postgraphile.org) for auto-generated GraphQL APIs from PostgreSQL schema
  - [GraphQL Yoga](https://the-guild.dev/graphql/yoga-server) for flexible GraphQL server setup and easy access to [Envelop](https://the-guild.dev/graphql/envelop) plugin ecosystem
  - [Grafast](https://grafast.org) for efficient GraphQL execution (query planning)
  - [Relay](https://relay.dev/docs/guides/graphql-server-specification) specification compliance
  - [Connection filter plugin](https://github.com/graphile-contrib/postgraphile-plugin-connection-filter) for advanced filtering
  - [Simplify inflection](https://github.com/graphile/simplify-inflection) for cleaner schema naming
  - No [N+1 problem](https://hygraph.com/blog/graphql-n-1-problem)
- 🔒 **Security**:
  - [GraphQL Armor](https://escape.tech/graphql-armor) for securing GraphQL endpoints with operation cost limits (`GRAPHQL_MAX_COMPLEXITY_COST`, falling back to a default limit when unset), depth limits, and more
  - Every GraphQL operation requires a valid access token via [`useGenericAuth`](https://the-guild.dev/graphql/envelop/plugins/use-generic-auth), with no setting to turn it off
  - Only Gatekeeper access tokens issued for this API are accepted once `AUTH_AUDIENCE_MODE=enforce`: a JWT must name `AUTH_AUDIENCE` (required, set it to the API's registered Gatekeeper resource; the API does not start without it) in its `aud`, so tokens for another API, an MCP server or only userinfo, and ID tokens, are refused; an opaque token is accepted when Gatekeeper's userinfo accepts it and names one of `AUTH_CLIENT_IDS` (unset, every opaque token is refused). JWTs must be EdDSA-signed, as Gatekeeper's are. `log` (the default) still accepts such tokens and logs each audience and client once; set `enforce` once the logs show none
  - Tenant isolation: every generated read and write is scoped to the caller (their own user row and posts) or to their workspace memberships from their access token claims, with Warden as an extra check on writes. Register every new table in `src/lib/graphql/plugins/tenantScope.plugin.ts` (and its owner in `src/lib/authz/tenancy.ts`): the schema surface test fails while any generated read or write is unscoped
  - JWT validation with remote JWKS support via [jose](https://github.com/panva/jose)
  - CORS with configurable allowed origins
  - Unexpected errors on REST routes answer a generic 500 (`src/lib/errors/errorHandler.ts`). To refuse a request with a status and message, return or throw `status(...)`, never a plain `Error`
  - Rate limiting with [elysia-rate-limit](https://github.com/rayriffy/elysia-rate-limit)
  - TLS/HTTPS support out of the box
  - GraphQL schema introspection disabled in production environments
- ⚡ **Optimal Performance**:
  - GraphQL parser and validation caching via Envelop plugins
  - PostgreSQL connection pooling
  - Optimized GraphQL execution with Grafast
- 🗄️ **Database Management**:
  - [Drizzle ORM](https://orm.drizzle.team) for type-safe database operations
  - Automated migrations with `drizzle-kit`
  - Database seeding with [drizzle-seed](https://orm.drizzle.team/docs/seed) and [Faker.js](https://fakerjs.dev)
  - [Drizzle Studio](https://orm.drizzle.team/drizzle-studio) for visual database management
- 🧪 **Testing**:
  - Unit tests with [Bun test runner](https://bun.sh/docs/cli/test)
  - [Testcontainers](https://testcontainers.com) for isolated PostgreSQL integration tests
  - [MSW (Mock Service Worker)](https://mswjs.io) for API mocking
  - Coverage reporting
- 🛠️ **Developer Experience**:
  - Hot reloading during development
  - Code quality with [Biome](https://biomejs.dev) for linting and formatting
  - Git hooks with [Husky](https://typicode.github.io/husky)
  - Spell check with [typos](https://github.com/crate-ci/typos) in CI and Git hooks
  - TypeScript strict mode with comprehensive type safety
  - [Knip](https://knip.dev) for unused dependency detection
  - Automated updates with [Renovate](https://docs.renovatebot.com)
  - Easy spin up with [Tilt](https://tilt.dev)
- 🚢 **Production Ready**:
  - Environment-specific configurations
  - Optimized build process
  - [OpenTelemetry](https://opentelemetry.io) integration for observability
  - Health check endpoints (`/health`, `/ready`) for container orchestration
  - Graceful shutdown handling (SIGTERM/SIGINT)
  - Security headers, rate limiting, and TLS/HTTPS

## Local Development

First, `cp .env.local.template .env.local` and fill in the values. Then, generate TLS certificates by running `bun src/scripts/generateTlsCert.ts`.

### Building and Running

Run `tilt up`, or:

Install dependencies:

```sh
bun install
```

Set up the database (only required once, to create the database):

```sh
bun db:setup
```

Run database migrations:

```sh
bun db:migrate
```

Run the dev server:

```sh
bun dev
```

### Database Scripts

| Script | Description |
|--------|-------------|
| `bun db:setup` | Create the database (first-time setup) |
| `bun db:generate` | Generate migration files from schema changes |
| `bun db:migrate` | Run pending migrations |
| `bun db:migrate:drop` | Drop a migration |
| `bun db:pull` | Introspect existing database schema |
| `bun db:push` | Push schema changes directly (dev only) |
| `bun db:seed` | Seed database with test data |
| `bun db:studio` | Open Drizzle Studio |

## Testing

```sh
bun test

# or in watch mode
bun test:watch

# or test with coverage reporting
bun test:coverage
```

Tests start a throwaway PostgreSQL container (Docker required), published on a loopback port Docker assigns and labeled `<package name>.test-db` with the owning test process's pid. A run only removes its own repo's containers whose run has exited, so concurrent runs (other worktrees, other services) never remove each other's databases. Each container also expires 6 hours after it starts: after that, any run of the same repo may remove it, so a container whose owner can never be confirmed gone does not linger.

| Variable | Required | Description |
| --- | --- | --- |
| `TEST_CONTAINER_TTL_SECONDS` | No | Seconds before a test container expires. Default `21600` (6 hours), minimum `3600`. It must exceed your longest test suite, since an expired container is removed even while its run is still using it. An invalid or too-small value falls back to the default with a warning |

## License

The code in this repository is licensed under Apache 2.0, &copy; [Omni LLC](https://omni.dev). See [LICENSE.md](LICENSE.md) for more information.
