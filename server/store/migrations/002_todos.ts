/**
 * Todos. Deliberately outside project versioning (no project_versions rows, no history snapshot):
 * each row has its own `version` for optimistic concurrency.
 *  - `block_id` has NO foreign key: blocks can be deleted and later restored with the same id, and
 *    the todo should re-attach. Readers treat an unknown block id as "project-wide".
 *  - `sort_key` is a fractional key (see server/domain/todos.ts); COLLATE "C" so byte order is the
 *    order regardless of the database locale.
 */
export const id = '002_todos';

export const sql = `
CREATE TABLE todos (
  id         TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  block_id   TEXT,
  done       BOOLEAN NOT NULL DEFAULT FALSE,
  sort_key   TEXT COLLATE "C" NOT NULL,
  version    BIGINT NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  data       JSONB NOT NULL DEFAULT '{}'
);

CREATE INDEX idx_todos_project ON todos(project_id, sort_key, id);
CREATE INDEX idx_todos_block   ON todos(project_id, block_id);
`;
