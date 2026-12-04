# Requirements

Requirements that the implementation and its tests must keep satisfying. Design detail lives in
[db-design.md](db-design.md); this file records **what must hold**, with acceptance criteria that
can be checked.

## R-DB-1: Config-only database portability

Status: accepted (2026-12-04); verified by `scripts/portability.sh` and `server/portability.test.ts` (criteria 1-6). Criterion 7 is section 15 of the design document. Design: [db-design.md](db-design.md), decision D12 and section 15.

**Requirement.** The application must run unchanged against any PostgreSQL 17 server it can reach:
the bundled container used today, or a managed offering from a cloud provider later. Moving
between them must need only changes to environment variables, secrets and deployment
configuration. It must never need a code change, a schema change, or a different build of the
image.

**Why.** The deployment starts on a single container for cost and simplicity. The product may
outgrow it, and the move to a provider must stay cheap and low-risk.

**Acceptance criteria.**

1. **Two connection strings.** `DATABASE_URL` serves ordinary queries and may point at a
   transaction-mode pooler. `DATABASE_DIRECT_URL` (default: the same as `DATABASE_URL`) serves
   migrations, the advisory lock around migration and import, and `LISTEN/NOTIFY`. Application
   queries use no session state (no `SET`, session-level advisory locks, named prepared
   statements or temporary tables).
2. **TLS from the URL only.** `sslmode` and `sslrootcert` in either URL are honoured. Nothing in
   the code forces TLS off. A wrong or missing CA produces a clear startup error.
3. **Version pinned and checked.** Production pins the server image by digest at major version 17.
   At startup the app logs `server_version_num`, refuses to run below major 17 and warns above it.
4. **No privileged SQL.** Migrations and runtime SQL contain no `CREATE EXTENSION`,
   `CREATE ROLE`, `ALTER SYSTEM`, superuser-only functions or server-side file access. Migrations
   run successfully as a non-superuser that owns only its database.
5. **No environment coupling in code.** No code path depends on host names, volume paths or the
   provider; the only differences between environments are configuration values.
6. **Proof by test.** A portability job runs the store contract and concurrency suites (a) against a
   TLS-enabled Postgres with `sslmode=verify-full`, and (b) with `DATABASE_URL` going through a
   transaction-mode pooler and `DATABASE_DIRECT_URL` direct, changing only environment variables
   between runs. The job runs on every change under `server/store/` and before any production move.
7. **Documented move.** The design document contains a move runbook (provision, restore,
   reconfigure, deploy, roll back) that needs no code change.

**Out of scope.** Backups, point-in-time recovery, failover and monitoring at the provider are the
provider's responsibility. Until a move, the backup item in the design document's open list applies.
