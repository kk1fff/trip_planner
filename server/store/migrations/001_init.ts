/** Initial schema. See docs/db-design.md section 5 for the rationale behind each column. */
export const id = '001_init';

export const sql = `
CREATE TABLE app_meta (
  key        TEXT PRIMARY KEY,
  value      JSONB NOT NULL,
  written_at TEXT NOT NULL
);

CREATE TABLE projects (
  id              TEXT PRIMARY KEY,
  current_version BIGINT NOT NULL,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  data            JSONB NOT NULL DEFAULT '{}'
);

CREATE TABLE sessions (
  session_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  expires_at BIGINT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  data       JSONB NOT NULL DEFAULT '{}'
);

CREATE TABLE blocks (
  id         TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  start_utc  BIGINT NOT NULL,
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
  instant_utc BIGINT,
  updated_at  TEXT NOT NULL,
  data        JSONB NOT NULL DEFAULT '{}',
  UNIQUE (project_id, slot, local_date)
);

CREATE TABLE project_versions (
  id            TEXT PRIMARY KEY,
  project_id    TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  version_num   BIGINT NOT NULL,
  base_version  BIGINT,
  is_checkpoint BOOLEAN NOT NULL DEFAULT FALSE,
  created_at    TEXT NOT NULL,
  data          JSONB NOT NULL DEFAULT '{}',
  UNIQUE (project_id, version_num)
);

CREATE TABLE project_version_payloads (
  version_id TEXT PRIMARY KEY REFERENCES project_versions(id) ON DELETE CASCADE,
  snapshot   JSONB NOT NULL,
  diff       JSONB NOT NULL
);

CREATE TABLE session_map_snapshots (
  session_id   TEXT PRIMARY KEY REFERENCES sessions(session_id) ON DELETE CASCADE,
  project_id   TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  image_base64 TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  data         JSONB NOT NULL DEFAULT '{}'
);

CREATE TABLE legacy_session_keys (
  old_key           TEXT PRIMARY KEY,
  active_project_id TEXT NOT NULL,
  created_at        TEXT NOT NULL,
  data              JSONB NOT NULL DEFAULT '{}'
);

CREATE INDEX idx_sessions_project     ON sessions(project_id);
CREATE INDEX idx_sessions_expires     ON sessions(expires_at);
CREATE INDEX idx_blocks_project_start ON blocks(project_id, start_utc, created_at);
CREATE INDEX idx_hotels_project       ON day_hotels(project_id);
CREATE INDEX idx_versions_project_num ON project_versions(project_id, version_num DESC);
CREATE INDEX idx_versions_checkpoints ON project_versions(project_id) WHERE is_checkpoint;
`;
