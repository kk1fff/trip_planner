# Database layer design (Postgres, cloud-ready)

Status: **implemented (steps 1-5 of section 13); release prep (step 6) pending.** Where the
implementation differs from the original design, the text below has been updated and the
differences are listed in section 16.
Scope: move persistence from the embedded SQLite file to a Postgres container, behind a hard
store boundary, with project-level concurrency control. Production already deploys through
**Toolkit CD** (app `travel`, section 11.1); local development and tests use Docker Compose
(section 11.2). No Kubernetes assumed.

## 1. Decisions

| # | Decision |
|---|---|
| D1 | **Postgres only.** SQLite is removed as a runtime backend. It remains only as a one-time import source. |
| D2 | Topology is `app` container + `db` (stock `postgres:17`) container. The "DB access layer" is an **in-process store module**, not a separate service. It can become a remote adapter later without touching callers. |
| D3 | **Hard store boundary**: one public entry (`server/store/index.ts`), async, coarse use-case methods, domain types only, typed errors, enforced by lint and tests. |
| D4 | **Hybrid schema**: real columns only for keys, foreign keys, uniqueness, filter/sort fields, versioning and housekeeping. Everything else lives in a `data JSONB` bag validated by per-entity zod schemas with a shape version `v`. |
| D5 | **`projects.current_version`** is the compare-and-set counter, from day one. Every project write carries a precondition. |
| D6 | **History is separate** from live tables, and split further into light metadata and heavy payloads. |
| D7 | **Version tokens at the API edge are signed and opaque**; the store and database use plain integers. A bare number from a caller is rejected. |
| D8 | **Import marker in Postgres** (`app_meta`) decides whether the SQLite import runs; "has data" is never the criterion. |
| D9 | Config is **environment variables**, with a `_FILE` variant for every secret (the platform mounts secrets as files and forbids them in `environment`). No config in the data folder. No fallback to SQLite, ever. |
| D10 | Postgres data lives in a **Docker named volume** (`cd-travel-pgdata` in production, `pgdata` locally). Backups via scheduled `pg_dump` (open item, section 14). |
| D11 | Conflict policy: a write is accepted if `baseVersion == current_version`, **or** if every version since `baseVersion` touched different things (`blk:<id>`, `hotel:<id>`, `project`). Bulk operations (`replacePlan`, `restoreVersion`) touch `*` and never rebase. This keeps a user and an agent editing different blocks from refusing each other. |
| D12 | **Config-only portability** (requirement R-DB-1 in [requirements.md](requirements.md)): moving from the container to a managed Postgres must need only configuration. Rules and acceptance tests are in section 15. |

## 2. Architecture

```
Browser ──HTTP/SSE──┐
                    ├─ app container ── services/ ── store/ ──(pg driver)──► db container (postgres:17)
MCP agent ──/mcp────┘      │                  │                                   │
                           │            ChangeNotifier                       Docker volume (pgdata)
                      events.ts (SSE)   (in-process now, LISTEN/NOTIFY later)
```

Layers, top to bottom, each importing only the one below it:

1. **Edge** (`index.ts` routes, `mcp.ts` tools, `events.ts`, `auth.ts`): parses requests, verifies
   version tokens, builds a `Precondition`, calls services. Knows nothing about SQL.
2. **Services** (`server/services/`): domain rules that today live in `db.ts`: validation,
   version diffing (`shared/versioning.ts`), snapshot composition, plan replacement
   orchestration inputs. Pure TypeScript over the `Store` interfaces.
3. **Store** (`server/store/`): the only code that talks to Postgres. Owns transactions,
   JSONB (de)serialisation, migrations, and the single write path that bumps versions.

`getSnapshot` (the UI state bundle) is a **service** function composed from small store reads, not a
store method (see section 9).

## 3. Repository layout

```
server/
  store/
    index.ts              the ONLY importable file: createStore(config), types, errors
    types.ts              Store interfaces, input/output types, Precondition, errors
    errors.ts             ConflictError, NotFoundError, ValidationError, StoreUnavailableError
    postgres/
      pool.ts             pg Pool, bigint->number parser, retry-on-start, redacted errors
      commit.ts           THE write path (section 6)
      projects.ts blocks.ts hotels.ts sessions.ts versions.ts mapSnapshots.ts
      shapes/             zod schemas for each `data` bag + upgrade functions
    migrations/
      001_init.sql ...
      runner.ts           applies files in order, under an advisory lock
    import/
      sqlite-import.ts    one-time importer (temporary; exempt from boundary lint)
    contract/             contract + concurrency tests (run against Postgres)
  services/               snapshot.ts, plan.ts, versions.ts, ...
  index.ts mcp.ts events.ts auth.ts   (callers)
```

Lint (`no-restricted-imports` or dependency-cruiser), run inside `npm run typecheck` and CI:
- outside `server/store/`: importing anything under `store/` except `store/index.ts` is an error;
- outside `server/store/`: importing `pg` or `node:sqlite` is an error;
- `server/store/**` may not import `services/`, Express, `index.ts`, or `mcp.ts`;
- `server/store/import/` may import `node:sqlite`; nothing else may.

## 4. Configuration

| Variable | Required | Purpose |
|---|---|---|
| `DATABASE_URL` | yes | e.g. `postgres://trip@db:5432/trip`. The password may be omitted from the URL. Missing = exit with a clear message. |
| `DATABASE_PASSWORD` / `DATABASE_PASSWORD_FILE` | one of them, if the URL has no password | Production uses the `_FILE` form (`/run/secrets/pg-password`). |
| `DATABASE_DIRECT_URL` | no (defaults to `DATABASE_URL`) | A **direct, non-pooled** connection for session-level work: migrations, the advisory lock around migration/import, and later `LISTEN/NOTIFY`. Needed when `DATABASE_URL` points at a transaction-mode pooler (section 15). Uses the same password source. |
| `DATABASE_POOL_MAX` | no (default 10) | Pool size for `DATABASE_URL`; keep below the provider's connection limit. |
| `SESSION_SECRET` / `SESSION_SECRET_FILE` | one of them | HMAC key for browser cookies **and** version tokens; same value on every instance. `_FILE` reads the file's **raw bytes**, exactly as the app reads the legacy `data/session_secret` today, so pointing it at that file keeps existing cookies valid. The plain variable is read as UTF-8 (min. 16 chars). The app no longer creates a secret file by itself. |
| `SESSION_TTL_DAYS` | no | unchanged (default 30) |
| `SQLITE_IMPORT_DIR` | no | folder holding the legacy `trip_planner.db` (production: the existing data volume, mounted read-only). Unset or missing = nothing to import. |

TLS is configured **only through the URL** (standard libpq parameters `sslmode`, `sslrootcert`), never
hard-coded; the same applies to `DATABASE_DIRECT_URL`.

Rule: for every secret `X`, `X_FILE` wins over `X`. Secret values are never logged or put in URLs.

Startup behaviour:
- connect with retry/backoff for ~60 s (the db container may still be starting);
- then exit non-zero with `Cannot reach Postgres at <host>:<port>/<db>: <driver error>`
  (password redacted). `restart: unless-stopped` retries;
- **never** fall back to another backend;
- the HTTP port opens **early**; `GET /api/health` returns **503** while connecting, migrating or
  importing, and **200** `{ ok, db: { reachable, schemaVersion }, import: { status }, sse }` once
  ready (it drops `dataDir` / `dbPath`). Toolkit CD has no `depends_on` and no healthcheck start
  period, so this endpoint plus the connect retry is what makes start-up ordering safe.

Using a new secret instead of the legacy one only invalidates browser cookies (users get a fresh
session). MCP session ids are not HMAC-based, so agent links keep working either way.

## 5. Schema

Conventions: ids are `TEXT` (existing id format kept); epoch columns are `BIGINT` (driver
parser returns JS numbers; values are well below 2^53); timestamps stay ISO-8601 `TEXT` for now
(`TIMESTAMPTZ` is a possible later change); the bag is `JSONB NOT NULL DEFAULT '{}'`.
**A field is a real column only if the database must index it, constrain it, join on it, or
filter/sort by it.**

```sql
-- 001_init.sql

CREATE TABLE app_meta (
  key        TEXT PRIMARY KEY,
  value      JSONB NOT NULL,
  written_at TEXT NOT NULL
);

CREATE TABLE projects (
  id              TEXT PRIMARY KEY,
  current_version BIGINT NOT NULL,                 -- compare-and-set counter (section 6)
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  data            JSONB NOT NULL DEFAULT '{}'
);

CREATE TABLE sessions (
  session_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  expires_at BIGINT NOT NULL,                      -- purge job
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  data       JSONB NOT NULL DEFAULT '{}'
);

CREATE TABLE blocks (
  id         TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  start_utc  BIGINT NOT NULL,                      -- ordering / range reads
  end_utc    BIGINT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  data       JSONB NOT NULL DEFAULT '{}'
);

CREATE TABLE day_hotels (
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  slot        TEXT NOT NULL,
  local_date  TEXT NOT NULL,
  instant_utc BIGINT,                              -- ordering
  updated_at  TEXT NOT NULL,
  data        JSONB NOT NULL DEFAULT '{}',
  UNIQUE (project_id, slot, local_date)
);

-- History: light metadata (listing, conflict checks) ...
CREATE TABLE project_versions (
  id            TEXT PRIMARY KEY,
  project_id    TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  version_num   BIGINT NOT NULL,
  base_version  BIGINT,                            -- provenance; NULL for unconditional writes
  is_checkpoint BOOLEAN NOT NULL DEFAULT FALSE,
  created_at    TEXT NOT NULL,
  data          JSONB NOT NULL DEFAULT '{}',       -- actor, action, summary, checkpointName,
                                                   -- touchedBlockIds, unconditionalReason
  UNIQUE (project_id, version_num)
);

-- ... and heavy payloads, separate so history listing and retention stay cheap.
CREATE TABLE project_version_payloads (
  version_id TEXT PRIMARY KEY REFERENCES project_versions(id) ON DELETE CASCADE,
  snapshot   JSONB NOT NULL,
  diff       JSONB NOT NULL
);

CREATE TABLE session_map_snapshots (
  session_id   TEXT PRIMARY KEY REFERENCES sessions(session_id) ON DELETE CASCADE,
  project_id   TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  image_base64 TEXT NOT NULL,                      -- own column: never dragged into session reads
  updated_at   TEXT NOT NULL,
  data         JSONB NOT NULL DEFAULT '{}'         -- width, height, zoom, center, bounds, drawings
);

CREATE TABLE legacy_session_keys (                 -- ported so old ?session= URLs still redirect;
  old_key           TEXT PRIMARY KEY,              -- droppable once they are out of circulation
  active_project_id TEXT NOT NULL,
  created_at        TEXT NOT NULL,
  data              JSONB NOT NULL DEFAULT '{}'    -- projectIds
);

CREATE INDEX idx_sessions_project     ON sessions(project_id);
CREATE INDEX idx_sessions_expires     ON sessions(expires_at);
CREATE INDEX idx_blocks_project_start ON blocks(project_id, start_utc, id);
CREATE INDEX idx_hotels_project       ON day_hotels(project_id);
CREATE INDEX idx_versions_project_num ON project_versions(project_id, version_num DESC);
CREATE INDEX idx_versions_checkpoints ON project_versions(project_id) WHERE is_checkpoint;
```

Every query that returns a list has an explicit `ORDER BY` (Postgres gives no implicit order).

### 5.1 `data` bag shapes (v1)

One zod schema per entity, in `store/postgres/shapes/`. Every field has a defined default. The
reader applies defaults, strips unknown keys, and upgrades older `v`. Writers always write the
latest `v` and validate before writing.

| Entity | Bag fields |
|---|---|
| project | `v, name, description, homeTimezone, dates[]` |
| session | `v, displayTimezone, displayTzPinned, hotelTzPolicy, selectedNodes[], activeBlockId, lastUserSeenAt` |
| block | `v, kind, topic, location, address, lat, lng, category, travelMode, durationText, costEstimate, notes, places[], updatedBy` |
| day hotel | `v, localTimezone, localTime, name, location, address, lat, lng, notes` |
| version meta | `v, actor, action, summary, checkpointName, touchedBlockIds[], unconditionalReason` |
| map snapshot | `v, width, height, zoom, center, bounds, drawings[]` |
| legacy key | `v, projectIds[]` |

Rules for the bag:
- **Never in the bag**: foreign keys, anything used in `WHERE`/`ORDER BY`/`UNIQUE`, version and
  housekeeping fields.
- Promoting a field later = add a column (or generated column from the JSONB), backfill, index.
  Removing a field = stop writing it; the reader strips it; old rows are rewritten lazily.
- **History snapshots are frozen shapes.** `project_version_payloads.snapshot` embeds entities in
  the shape of their day. Restore must run old shapes through the same upgrade functions.
  Contract tests keep one fixture per historical shape.
- Partial updates must not clobber concurrent field changes: block updates merge in SQL
  (`data = data || $patch`) inside the version-checked transaction.

## 6. Concurrency and versioning

### 6.1 Three distinct things

| Name | Lives in | Meaning |
|---|---|---|
| `current_version` | `projects` column | Counter, +1 per committed project change. Compare-and-set target. |
| `baseVersion` | request parameter (as a signed token, section 7) | "The version I based this edit on." |
| history rows | `project_versions` | Immutable record of each version, including `base_version` as provenance. |

Invariants:
- `current_version` = highest `version_num` for the project (gaps allowed after pruning).
- A project is created at version 1 in the same transaction as its first history row. (This
  removes today's "reading a snapshot may insert a baseline version" side effect.)
- Exactly one version bump per committed change; data change, version bump, and history insert are
  one transaction.

### 6.2 The precondition

```ts
type Precondition =
  | { baseVersion: number }                          // integer, internal only
  | { unconditional: true; reason: string };         // greppable; recorded in history

interface WriteResult { newVersion: number; }
```

Every method that changes project content takes `Precondition` as its **first parameter**.
`unconditional` can only be constructed by internal code (the SQLite import, admin tooling). The
edge never builds it from request data.

### 6.3 The single write path (`store/postgres/commit.ts`)

```
commit(pre, projectId, touchedBlockIds, apply):
  BEGIN
  UPDATE projects SET current_version = current_version + 1, updated_at = now
   WHERE id = $projectId AND ($unconditional OR current_version = $baseVersion)
   RETURNING current_version                         -- 0 rows -> ROLLBACK, throw ConflictError
  apply(tx)                                          -- the actual data change
  INSERT INTO project_versions (... base_version, is_checkpoint, data{touchedBlockIds,...})
  INSERT INTO project_version_payloads (snapshot, diff)
  COMMIT
```

Raw table writes are not exported, so adapters cannot change project content without going through
`commit`. `ConflictError` carries the current version and enough state for the caller to re-read.

Block-level rebase (deferred, D11): later, a single-block write whose `baseVersion` is stale may
still succeed if none of `touchedBlockIds` of versions in `(base, current]` overlaps the blocks it
touches. This needs only the light `project_versions` table, which already stores that data.

### 6.4 Store interfaces

```ts
interface ProjectReadStore {
  getProject(id): Promise<Project | null>
  listBlocks(projectId): Promise<TripBlock[]>
  getBlock(id): Promise<TripBlock | null>
  listHotels(projectId): Promise<DayHotel[]>
  getHotel(id): Promise<DayHotel | null>
  listVersions(projectId, opts): Promise<VersionSummary[]>      // light table only
  getVersion(projectId, versionIdOrNum): Promise<VersionDetail | null>  // joins payload
  getLatestVersionSummary(projectId): Promise<VersionSummary | null>
}

interface ProjectWriteStore {            // every method: (pre: Precondition, ...)
  updateProject(pre, projectId, patch): Promise<WriteResult>
  deleteProject(pre, projectId): Promise<WriteResult | void>
  createBlock(pre, projectId, input): Promise<WriteResult & { block: TripBlock }>
  updateBlock(pre, blockId, patch): Promise<WriteResult & { block: TripBlock }>
  deleteBlock(pre, blockId): Promise<WriteResult>
  upsertDayHotel(pre, projectId, input): Promise<WriteResult & { hotel: DayHotel }>
  deleteDayHotel(pre, hotelId): Promise<WriteResult>
  replacePlan(pre, projectId, plan): Promise<WriteResult>       // one transaction
  saveCheckpoint(pre, projectId, name): Promise<WriteResult>
  restoreVersion(pre, projectId, versionId): Promise<WriteResult> // appends a new version
}

interface ProjectCreateStore {           // no precondition: nothing exists yet
  createProject(input): Promise<Project>                          // starts at version 1
  branchProject(sourceProjectId, versionId, input): Promise<Project>
}

interface SessionStore {                 // single writer (browser); no project version involved
  createSession(projectId): Promise<SessionState>
  getSession(id): Promise<SessionState | null>
  touchSession(id): Promise<boolean>
  renewSession(id): Promise<'renewed' | 'fresh' | 'gone'>
  deleteSession(id): Promise<void>
  purgeExpiredSessions(): Promise<number>
  listProjectSessions(projectId): Promise<SessionState[]>
  updateSessionState(id, patch): Promise<SessionState>
  claimLegacySessionKey(oldKey): Promise<LegacyClaim | null>
  upsertMapSnapshot(sessionId, input): Promise<void>
  getMapSnapshot(sessionId, opts): Promise<MapSnapshotRecord | null>
}

interface Store extends ProjectReadStore, ProjectWriteStore, ProjectCreateStore, SessionStore {
  close(): Promise<void>
  health(): Promise<{ reachable: boolean; schemaVersion: number }>
}
```

Session state is last-write-wins by design. It is stamped with `updatedAt` and the project version
it refers to (returned by `get_active_context`) so the agent can judge staleness. It is not
versioned for concurrency.

### 6.5 Errors

`ConflictError` (stale/invalid precondition), `NotFoundError`, `ValidationError`,
`StoreUnavailableError`. Callers never inspect driver error codes.

## 7. Version tokens at the API edge

The version is a concurrency token, not a credential. The token makes it **unforgeable**, so an
agent cannot invent or reuse-from-memory a number.

```
token = `${versionNum}.${base64url(HMAC_SHA256(SECRET, "ver\n" + projectId + "\n" + versionNum)).slice(0, 22)}`
```

- Reads (MCP tools, HTTP snapshot/plan responses) return `projectVersion` as the token.
- Writes send it back as `baseVersion` (MCP argument) or `If-Match` header / body field (HTTP).
- **One conversion point**: `verifyVersionToken(projectId, token) -> number` at the edge. It is the
  only way a request becomes a `Precondition`. The store never sees tokens.
- zod schemas for every write tool and body accept **only the token string**. A bare number is a
  validation error. A test sends a bare number to every write endpoint and expects rejection.
- Invalid signature, wrong project, or stale number all produce the same response: `409`/tool
  error with the current token and the instruction "re-read the plan and retry".
- Responses may show the plain number for display ("v13"); no input accepts it.
- Domain separation (`"ver\n"` prefix) keeps tokens distinct from cookie signatures
  (`auth.ts`). Rotating `SESSION_SECRET` just makes old tokens fail verification, which looks like
  a normal conflict.

Things the edge never trusts from a client: `unconditional`, `actor` (derived from the transport:
browser cookie vs MCP), touched-block lists, diffs, `base_version` (taken from the verified token).

### 7.1 Where preconditions are required

HTTP write routes: `PATCH /projects/:id`, `DELETE /projects/:id`, `POST /plan`, `POST|PATCH|DELETE
/blocks`, `PUT|DELETE /hotels`, `POST /checkpoints`, `POST /versions/:id/restore`. (`POST /projects`
and `/versions/:id/branch` create new projects and need none; session and map-snapshot routes use
`SessionStore`.)

MCP write tools: `create_block`, `augment_block`, `delete_block`, `set_day_hotel`,
`remove_day_hotel`, `build_full_plan`, `restore_project_version` get a required `baseVersion`.
`create_project` needs none. Read tools (`get_project_plan`, `get_active_context`,
`list_project_versions`, all write results) return `projectVersion`.

UI: the client already holds the current version in its snapshot and sends it with every write;
a `409` triggers a refetch and a short notice instead of a silent overwrite.

### 7.2 Enforcement layers

1. **Types**: `Precondition` is required and first on every write method; a type-level test asserts
   no method on `ProjectWriteStore` lacks it.
2. **Single write path**: only `commit` changes project content (lint keeps table writes private).
3. **Edge schemas**: tokens only; bare numbers rejected.
4. **Tests**: every write method, via a registry, is exercised with stale base (conflict, no
   change), correct base (version +1 exactly once), and `unconditional` (recorded). A registry test
   fails CI if a `Store` method is not classified `read` or `write`.
5. *(optional, later)* a Postgres constraint trigger asserting that any `blocks`/`day_hotels`
   change in a transaction also changed `projects.current_version`.

## 8. History and retention

- `project_versions` stays small; listing history and conflict checks never read payloads.
- `project_version_payloads` can be pruned or moved independently. Planned policy (not in v1):
  keep checkpoints and the latest N payloads, drop older automatic payloads; a restore of a pruned
  version reports "payload unavailable".
- Live tables never join history. Only the history panel, restore, and the conflict check do.
- `restoreVersion` is non-destructive: it appends a new version whose content equals the old one.

## 9. Snapshot (UI state) and live updates

`getSnapshot(sessionId)` becomes a service composing `getSession`, `getProject`, `listBlocks`,
`listHotels`, `getLatestVersionSummary`. It has no side effects (baseline versions are created at
project creation). It is stamped with `(projectVersion, session.updatedAt)`.

`ChangeNotifier` (small interface beside the store):
```ts
interface ChangeNotifier {
  publish(e: { projectId: string; version: number; reason: string }): Promise<void>
  subscribe(handler: (e) => void): () => void
}
```
- Now: in-process implementation (single instance), same behaviour as `events.ts` today.
- Later (second web instance, or MCP split off): Postgres `LISTEN/NOTIFY` implementation. The event
  carries a version, not a snapshot; the receiving node builds the project part once per update
  (keyed by version) and fills each client's own `session` part.
- A write publishes after commit, never before.

Future optimisation, not in v1: skip pushes when the version is unchanged; build the shared
project payload once per update instead of once per client.

## 10. One-time SQLite import

Lives in `store/import/`, outside the boundary lint. Runs at startup, **after** migrations, under a
Postgres advisory lock so two instances cannot both import.

```
read app_meta['sqlite_import']
  present (any status)                             -> skip, forever
  absent, legacy trip_planner.db exists,
          projects table empty                     -> import in ONE transaction,
                                                      write marker {status:'imported', counts, at}
                                                      in the SAME transaction
  absent, no legacy db                             -> write marker {status:'fresh_install'}
  absent, legacy db exists, projects not empty     -> do NOT import; log a warning;
                                                      write marker {status:'skipped_nonempty'}
```

Mapping rules:
- Copy order (FK order): projects, blocks, day_hotels, project_versions (+ payload split),
  sessions, session_map_snapshots, legacy_session_keys.
- Scalar columns map directly; every other column folds into `data` with `v: 1` and camel-cased keys.
- `*_json` text columns are parsed into native JSON (a row that fails to parse aborts the import).
- `projects.current_version` = max `version_num` for the project. A project with no version rows
  gets a version-1 baseline created, as in the current `ensureBaselineVersion`.
- `project_versions.snapshot_json` / `diff_json` go to `project_version_payloads`; the rest to the
  light row. Imported history rows use `base_version = NULL`.
- Sessions are **copied** (agent links and cookies reference their ids).
- Verification before commit: per-table row counts match; version numbers contiguous per project;
  no orphaned foreign keys. Any mismatch rolls back and aborts startup loudly.
- The legacy volume is mounted **read-only**. The importer first copies `trip_planner.db` (and a
  `-wal` file if one is present) into a temporary directory in the container and opens the copy,
  because SQLite cannot reliably open a WAL database on a read-only filesystem. A clean shutdown of
  the old app already checkpoints the WAL (`closeDatabase` on SIGTERM). The original files are
  **never modified, deleted or renamed**: they are the rollback path. Remove the mount by hand later. The importer module can be deleted after migration; the
  marker stays.

## 11. Deployment

### 11.1 Production: Toolkit CD (existing app `travel`)

The planner already runs through Toolkit CD as app `travel` (`travel.wnet.fyi`, image
`registry.wnet.fyi/travel:v21`, one `web` service, Docker volume `cd-travel-data` mounted at
`/app/data`, strategy `recreate`, `rollbackOnFailure: true`). The cutover is therefore a
**configuration change to that live app**, committed through the Toolkit CD MCP tools, not a new
deployment target. Platform facts (from its onboarding guide and config schema) and what they mean
for this design:

| Platform fact | Consequence |
|---|---|
| Multi-service apps; services share a private network and reach each other by service name; only routed services are exposed | `db` is a second service in `travel`, with no route, reachable as `db:5432` |
| No `depends_on`, no healthcheck start period; deploy waits for all services healthy | The app retries Postgres itself and serves 503 on `/api/health` until ready (section 4). Healthcheck `retries` up to 20 and a larger `deployment.timeoutSeconds` leave room for first-time migration and import |
| Secrets are host files under `D:\ToolkitAppSecrets`, mounted at `/run/secrets/<name>`, never in `environment` | `_FILE` variants for secrets (section 4); the operator pre-creates the files |
| Images are pinned by `@sha256` digest; custom images go to `registry.wnet.fyi`, built for `linux/amd64`; public images may be referenced by digest | Build and push the app image; pin `postgres:17@sha256:<digest>` |
| Hardening: `cap_drop: ALL`, `no-new-privileges`, no privileged, numeric non-root `user` recommended | Run `db` as `user: "999:999"` so the image entrypoint needs no chown/gosu. The new named volume inherits the image directory's ownership on first use. **Verify at first deploy** |
| Volumes: `docker-volume` (`create-if-missing`, `retain`) or bind mounts under `D:\ToolkitApps` | New volume `cd-travel-pgdata` for Postgres; existing `cd-travel-data` kept and mounted read-only for the import |
| Only the `recreate` strategy, plus `rollbackOnFailure` | The short downtime is acceptable; a failed deploy rolls back to the v21 app on the untouched `cd-travel-data` |

Target configuration (illustrative; real digests are filled in at rollout):

```yaml
apiVersion: toolkit/v1
name: travel
lifecycle: active
deployment: { strategy: recreate, rollbackOnFailure: true, timeoutSeconds: 300 }
routes:
  - { hostname: travel.wnet.fyi, port: 3001, profile: standard, protocol: http, service: web }
secrets:
  pg-password: { file: 'D:\ToolkitAppSecrets\travel\pg-password' }   # operator creates this file
volumes:
  data:   { type: docker-volume, name: cd-travel-data,   provisioning: create-if-missing, deletionPolicy: retain }  # existing
  pgdata: { type: docker-volume, name: cd-travel-pgdata, provisioning: create-if-missing, deletionPolicy: retain }  # new
services:
  web:
    image: registry.wnet.fyi/travel:v22@sha256:<built at rollout>
    user: "10001:10001"
    environment:
      NODE_ENV: production
      PORT: "3001"
      DATABASE_URL: postgres://trip@db:5432/trip
      DATABASE_PASSWORD_FILE: /run/secrets/pg-password
      SESSION_SECRET_FILE: /app/data/session_secret      # legacy file: existing cookies stay valid
      SQLITE_IMPORT_DIR: /app/data
    secrets: [pg-password]
    mounts: [{ volume: data, target: /app/data, readOnly: true }]
    healthcheck: { command: [node, -e, "fetch('http://127.0.0.1:3001/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"], intervalSeconds: 10, retries: 20, timeoutSeconds: 10 }
  db:
    image: postgres:17@sha256:<resolved at rollout>
    user: "999:999"
    environment:
      POSTGRES_USER: trip
      POSTGRES_DB: trip
      POSTGRES_PASSWORD_FILE: /run/secrets/pg-password
      PGDATA: /var/lib/postgresql/data/pgdata
    secrets: [pg-password]
    mounts: [{ volume: pgdata, target: /var/lib/postgresql/data }]
    healthcheck: { command: [pg_isready, -U, trip, -d, trip], intervalSeconds: 5, retries: 12, timeoutSeconds: 5 }
verification:
  http: { service: web, port: 3001, path: /api/health, expectedStatus: 200 }
```

`DATA_DIR` disappears from the app's environment: nothing is written there any more. The existing
`session_secret` file (written by the old app as uid 10001, which the new `web` also uses) is read
through `SESSION_SECRET_FILE`, so no secret has to be recreated. It can be moved into a real host
secret file later.

### 11.2 Local development and tests (Compose in the repo)

```yaml
services:
  app:
    build: .
    ports: ["3001:3001"]
    environment:
      DATABASE_URL: postgres://trip:${PG_PASSWORD}@db:5432/trip
      SESSION_SECRET: ${SESSION_SECRET}
    depends_on: { db: { condition: service_healthy } }
  db:
    image: postgres:17
    environment: { POSTGRES_USER: trip, POSTGRES_PASSWORD: "${PG_PASSWORD}", POSTGRES_DB: trip }
    volumes: [pgdata:/var/lib/postgresql/data]
    healthcheck: { test: ["CMD-SHELL", "pg_isready -U trip -d trip"], interval: 5s, retries: 12 }
volumes: { pgdata: {} }
```

Secrets in a git-ignored `.env`. A `test` profile (or CI service) provides a throwaway Postgres for
the test suites (section 12). `docker compose down -v` deletes `pgdata`; plain `down` does not.

### 11.3 Cutover runbook (Toolkit CD)

1. **Operator:** create the host secret file `D:\ToolkitAppSecrets\travel\pg-password`. Back up the
   `cd-travel-data` volume (tar of `trip_planner.db*` and `session_secret`).
2. **Build and push** the new app image for `linux/amd64` to `registry.wnet.fyi`
   (`docker buildx build --platform linux/amd64 ... --push`), read its digest with
   `docker buildx imagetools inspect`, and resolve the pinned `postgres:17` digest.
3. **Preview:** `list_apps` for the current `main` commit, then `preview_change` with edits to the
   `travel` app (new `db` service, `pgdata` volume, `pg-password` secret, new `web` image and
   environment, read-only `data` mount). Review the diff and replacement effects.
4. **Approval gate:** `commit_change` deploys to the live app, so it is done only after explicit
   approval in chat for that specific preview.
5. **Watch:** poll `get_operation` until `applied` or `failed`. The `recreate` strategy stops the old
   v21 app (a clean SQLite close), starts `db` and `web`; `web` retries until Postgres is ready,
   migrates, imports, writes the marker, then turns healthy. Verification hits `/api/health`.
6. **Check:** `/api/health` shows `import.status = imported`; open a project, view history, use an
   existing MCP session link. Check Postgres file ownership and startup on `db` (hardening risk
   above).
7. **Rollback:** automatic on failure (`rollbackOnFailure`), or manual by committing the previous
   config (image v21, no `db`). `cd-travel-data` is never modified, so v21 resumes on its old data.
   Edits made on Postgres after cutover are the only loss.
8. **Later cleanup:** once confident, drop the `data` mount from `web` (the volume itself is
   retained) and move the session secret to a host secret file if desired.

## 12. Testing

Postgres is required for every run (locally via a Compose `test` profile, in CI as a service).
No silent skipping: in CI a missing Postgres fails the job; locally it prints a clear message.
Each test file gets its own schema (`CREATE SCHEMA t_<id>`, `search_path`) for isolation.

| Suite | Covers |
|---|---|
| Store contract | CRUD per entity; shape upgrades (one fixture per historical `v`); ordered results; BIGINT returned as numbers; transaction rollback leaves nothing behind (`replacePlan` fails mid-way); typed errors |
| Concurrency | parallel writers on one project: exactly one succeeds per base version; version numbers contiguous and unique; stale base = `ConflictError` with no change; `unconditional` recorded |
| Precondition registry | every write method classified; type-level assertion that all write methods take `Precondition` first |
| Edge | tokens verify, forged/other-project/stale tokens rejected the same way; bare numbers rejected by every write schema; `actor` derived from transport |
| App-level | existing `http.test.ts`, `verify.test.ts`, `session-tz.test.ts`, `places.test.ts` ported to the new store and run on Postgres |
| Import | fixture SQLite file (including an old-shape history snapshot) imports correctly; marker semantics for all four branches; re-run is a no-op; count/orphan verification fails loudly on corrupted input |
| Lint | boundary rules fail on a deliberate violation |
| Portability job | the contract and concurrency suites run against TLS-enabled Postgres and through a transaction-mode pooler (section 15) |

## 13. Rollout plan

1. **Foundations** (including the portability rules of section 15): lint rules, `store/types.ts` (interfaces, errors, `Precondition`), migration
   runner and `001_init.sql`, Postgres pool with retry and redacted errors, Compose files.
2. **Postgres adapter + contract/concurrency tests**, with the shape schemas and `commit`.
3. **Services layer** (snapshot, plan, versions) extracted from `db.ts`; app rewired to the async
   store; `db.ts` deleted. Existing app-level tests green on Postgres.
4. **Edge**: signed tokens, required `baseVersion` on write routes and MCP tools, `409` handling in
   the client, `projectVersion` in all read results.
5. **SQLite importer + marker + health reporting** (503 until ready), `_FILE` secret loading, import
   tests, cutover runbook rehearsed on a copy of real data.
6. **Release prep:** local Compose and test profile, `linux/amd64` image build and push to the
   registry, Toolkit CD config prepared and previewed (section 11.1), operator creates the
   Postgres password secret file. The commit is made only after explicit approval.
7. **Later**: `LISTEN/NOTIFY` notifier and per-update snapshot building; payload retention policy;
   move map images to object storage; block-level rebase; `TIMESTAMPTZ`/column promotions as needed.

Steps 1-3 change no user-visible behaviour except the backend. Step 4 changes API contracts
(`baseVersion` required) and must ship together with the client and any saved MCP prompts/skills.

## 14. Open items (not blocking)

- **Authorization strength**: project ids and session ids are today's capability (no accounts).
  Review ID entropy and add rate limiting before a public cloud deployment.
- **Payload retention**: pick numbers (keep N, age limit, checkpoints forever).
- **Rebase rule** (D11): implemented; revisit the touched-key granularity after observing real conflict rates.
- **Multi-instance**: needs the Postgres notifier from step 7 before running more than one web
  replica; until then run exactly one app container.
- **Backups**: Toolkit CD only retains volumes; it has no scheduler. Options: a small `backup`
  service in the app running `pg_dump` on a loop into a bind mount under `D:\ToolkitApps`, or a
  host-level job. Decide before relying on Postgres as the only copy of the data.
- **Hardened Postgres**: confirm `postgres:17` starts under `user: 999:999`, `cap_drop: ALL` and
  `no-new-privileges` on a fresh `cd-travel-pgdata` volume (first deploy, with rollback available).
- **Map images**: 4 MB base64 rows are tolerable in Postgres for now; object storage later.

## 15. Portability checklist (requirement R-DB-1)

Goal: the same image runs against the bundled container today and a managed Postgres later, with
**only environment variables and secrets changing**. Each rule below is testable and is mirrored in
`docs/requirements.md` as acceptance criteria.

| # | Rule | How it is met | How it is tested |
|---|---|---|---|
| P1 | **Direct connection for session-level work.** Anything that needs one stable session (migrations, advisory lock, import, `LISTEN/NOTIFY`) uses `DATABASE_DIRECT_URL`; ordinary queries use `DATABASE_URL`, which may point at a pooler. | Two pools in `store/postgres/pool.ts`; the second defaults to the first. Application queries never use session state (no `SET`, no session-level advisory locks, no prepared-statement names, no temp tables) | Portability job runs the full contract and concurrency suites with `DATABASE_URL` going through PgBouncer in transaction mode and `DATABASE_DIRECT_URL` direct |
| P2 | **TLS by URL only.** `sslmode` and `sslrootcert` in the connection URL are honoured for both URLs; nothing forces TLS off. | The pool passes the URL through unchanged; the password comes from `_FILE` or env, separately | Portability job starts a Postgres with TLS (self-signed CA) and runs the suites with `sslmode=verify-full`; a second run with a wrong CA must fail with a clear message |
| P3 | **Pinned and checked version.** Production pins `postgres:17@sha256:...`. At startup the app reads `server_version_num`, logs it, **refuses** to run on a major version below 17 and **warns** on a higher, untested one. | Check in `pool.ts`, result also shown on `/api/health` | Unit test with fake version values; CI runs against the pinned image. A major upgrade = bump the pin and run the suites |
| P4 | **No privileged SQL.** Migrations and runtime SQL use no `CREATE EXTENSION`, `CREATE ROLE`, `ALTER SYSTEM`, superuser-only functions, server-side file access (`COPY ... FROM FILE`), or hard-coded database/schema names beyond the connection's own. | Migration lint (a forbidden-statement scan) | The portability job runs migrations as a non-superuser that owns only its database |
| P5 | **Config is the only environment coupling.** No code path reads hostnames, volume paths or provider names; no behaviour keys off "is this the container". | Review rule + the boundary lint | The portability job is itself the proof: it changes only environment variables between runs |
| P6 | **Operations are the provider's.** Backups, PITR, failover and monitoring are not implemented in the app. Until moved, the backup open item in section 14 applies. | Documentation | Runbook check before the first move |

Move runbook (when the time comes), expected to be configuration only:
1. Provision Postgres 17 at the provider; create the database and an owner role without superuser.
2. `pg_dump` from the container and restore into the provider (or use the provider's import tool).
3. Set `DATABASE_URL` (and `DATABASE_DIRECT_URL` if the provider pools), the password secret, and any
   TLS URL parameters in the deployment config; remove the `db` service and its volume mount.
4. Deploy. The import marker is already in `app_meta`, so nothing re-imports.
5. Roll back by restoring the previous configuration (the container data is untouched until deleted).

## 16. Implementation notes (differences from the original design)

- **Domain logic lives in `server/domain/`** (pure functions: building blocks, hotels, projects,
  session patches, map snapshot validation) and `server/snapshot.ts` (composes the UI snapshot
  from the store). The store only persists; it does not decide what a valid block is beyond the
  domain functions it is handed. `server/boundary.test.ts` enforces this layering.
- **Migrations are TypeScript modules** (`store/migrations/*.ts` exporting SQL strings), not `.sql`
  files, so the build needs no copy step. They run under a startup advisory lock on the direct
  connection.
- **Boundary enforcement is a test, not a lint rule** (`server/boundary.test.ts`): driver imports
  only inside `store/`, nothing outside reaches into `store/` except `store/index`, domain and
  shared code stay pure, every `ProjectWriteStore` method takes `Precondition` first. It runs in
  `npm test` and therefore in `npm run typecheck`'s sibling CI step.
- **Test isolation uses one database per test file** (created and dropped through the admin
  connection), not one schema per file. `npm test` starts a throwaway Postgres through
  `docker-compose.test.yml`; CI uses a service container (`TEST_DATABASE_URL`).
- **`saveCheckpoint` has no precondition**: it labels existing history and changes no content.
- **Every response about a project carries `X-Project-Version`**, so a client that has not loaded
  the snapshot can still obtain a token (`GET /api/projects/:id`).
- **Portability proof** is `scripts/portability.sh` (TLS `verify-full`, wrong CA must fail,
  transaction-mode PgBouncer), plus `server/portability.test.ts` (version check, forbidden-SQL
  scan, migrate/serve as a non-superuser owning only its database). CI job: `portability`.
- **Client** keeps only the newest token per project (`client/versionSync.ts`), sends it as
  `If-Match`, serialises content writes per project, and on `409` reloads the snapshot and tells
  the user their change was not applied.
