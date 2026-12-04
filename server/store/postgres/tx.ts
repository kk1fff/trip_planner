import type {
  DayHotel,
  Project,
  ProjectVersionSnapshot,
  TripBlock,
  VersionDiff,
} from '../../../shared/types.js';
import { computeVersionDiff } from '../../../shared/versioning.js';
import { genId, nowIso } from '../../domain/common.js';
import type { BlockFields } from '../../domain/blocks.js';
import type { HotelFields } from '../../domain/hotels.js';
import type { ProjectFields } from '../../domain/projects.js';
import type { Queryable } from './pool.js';
import {
  blockBag,
  hotelBag,
  mapBlock,
  mapHotel,
  mapProject,
  projectBag,
  versionBag,
} from './rows.js';

/** SQL building blocks shared by the write paths. All take the transaction (or pool). */

export async function loadProject(q: Queryable, id: string): Promise<Project | null> {
  const { rows } = await q.query('SELECT * FROM projects WHERE id = $1', [id]);
  return rows[0] ? mapProject(rows[0]) : null;
}

export async function loadBlocks(q: Queryable, projectId: string): Promise<TripBlock[]> {
  const { rows } = await q.query(
    'SELECT * FROM blocks WHERE project_id = $1 ORDER BY start_utc ASC, created_at ASC, id ASC',
    [projectId]
  );
  return rows.map(mapBlock);
}

export async function loadHotels(q: Queryable, projectId: string): Promise<DayHotel[]> {
  const { rows } = await q.query(
    'SELECT * FROM day_hotels WHERE project_id = $1 ORDER BY local_date ASC, slot ASC',
    [projectId]
  );
  return rows.map(mapHotel);
}

export async function buildSnapshot(q: Queryable, projectId: string): Promise<ProjectVersionSnapshot> {
  const proj = await loadProject(q, projectId);
  if (!proj) throw new Error(`Project "${projectId}" not found.`);
  return {
    project: {
      name: proj.name,
      description: proj.description,
      homeTimezone: proj.homeTimezone,
      dates: proj.dates,
    },
    blocks: await loadBlocks(q, projectId),
    hotels: await loadHotels(q, projectId),
  };
}

export async function updateProjectRow(
  q: Queryable,
  projectId: string,
  f: ProjectFields,
  now = nowIso()
): Promise<void> {
  await q.query('UPDATE projects SET data = $2::jsonb, updated_at = $3 WHERE id = $1', [
    projectId,
    JSON.stringify(projectBag(f)),
    now,
  ]);
}

export async function touchProject(q: Queryable, projectId: string, now = nowIso()): Promise<void> {
  await q.query('UPDATE projects SET updated_at = $2 WHERE id = $1', [projectId, now]);
}

export async function insertBlockRow(
  q: Queryable,
  projectId: string,
  f: BlockFields,
  opts?: { id?: string; createdAt?: string; updatedAt?: string }
): Promise<string> {
  const now = nowIso();
  const id = opts?.id ?? genId(f.kind === 'transition' ? 'tr' : 'blk');
  await q.query(
    `INSERT INTO blocks (id, project_id, start_utc, end_utc, created_at, updated_at, data)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
    [
      id,
      projectId,
      f.startUtc,
      f.endUtc,
      opts?.createdAt ?? now,
      opts?.updatedAt ?? now,
      JSON.stringify(blockBag(f)),
    ]
  );
  return id;
}

export async function insertHotelRow(
  q: Queryable,
  projectId: string,
  f: HotelFields,
  opts?: { id?: string; updatedAt?: string }
): Promise<string> {
  const id = opts?.id ?? genId('htl');
  await q.query(
    `INSERT INTO day_hotels (id, project_id, slot, local_date, instant_utc, updated_at, data)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
    [id, projectId, f.slot, f.localDate, f.instantUtc, opts?.updatedAt ?? nowIso(), JSON.stringify(hotelBag(f))]
  );
  return id;
}

/** Drops a deleted block/hotel from every live session's selection of that project. */
export async function pruneSessionSelections(
  q: Queryable,
  projectId: string,
  opts: { nodeKey: string; blockId?: string }
): Promise<void> {
  const { rows } = await q.query(
    'SELECT session_id, data FROM sessions WHERE project_id = $1 AND expires_at > $2',
    [projectId, Date.now()]
  );
  for (const r of rows) {
    const data = (r.data ?? {}) as { selectedNodes?: string[]; activeBlockId?: string | null };
    const selected = Array.isArray(data.selectedNodes) ? data.selectedNodes : [];
    const filtered = selected.filter((k) => k !== opts.nodeKey);
    const active = data.activeBlockId ?? null;
    const nextActive = opts.blockId && active === opts.blockId ? null : active;
    if (filtered.length !== selected.length || nextActive !== active) {
      await q.query(
        `UPDATE sessions
         SET data = jsonb_set(jsonb_set(data, '{selectedNodes}', $2::jsonb), '{activeBlockId}', $3::jsonb),
             updated_at = $4
         WHERE session_id = $1`,
        [r.session_id, JSON.stringify(filtered), JSON.stringify(nextActive), nowIso()]
      );
    }
  }
}

/** Clears selection/focus in every session of a project (after a wholesale plan change). */
export async function resetProjectSessions(q: Queryable, projectId: string): Promise<void> {
  await q.query(
    `UPDATE sessions
     SET data = jsonb_set(jsonb_set(data, '{selectedNodes}', '[]'::jsonb), '{activeBlockId}', 'null'::jsonb),
         updated_at = $2
     WHERE project_id = $1`,
    [projectId, nowIso()]
  );
}

/** Touch keys of a diff: what a later conflicting writer must not have changed. */
export function touchedKeysFromDiff(diff: VersionDiff): string[] {
  const keys: string[] = [];
  for (const b of diff.blocks) keys.push(`blk:${b.id}`);
  for (const h of diff.hotels) keys.push(`hotel:${h.id}`);
  if (diff.projectChanges.length > 0) keys.push('project');
  return keys;
}

export interface RecordVersionOpts {
  projectId: string;
  versionNum: number;
  baseVersion: number | null;
  actor: 'user' | 'agent';
  action: string;
  summary: string;
  checkpointName?: string | null;
  prevSnapshot: ProjectVersionSnapshot | null;
  snapshot: ProjectVersionSnapshot;
  /** Bulk operations record `['*']`: any later writer based on an older version conflicts. */
  bulk?: boolean;
  unconditionalReason?: string | null;
  summarize: (action: string, diff: VersionDiff) => string;
}

/** Inserts one history row (light metadata + heavy payload). Returns the new row's id. */
export async function insertVersion(q: Queryable, o: RecordVersionOpts): Promise<string> {
  const diff = computeVersionDiff(o.prevSnapshot, o.snapshot);
  const summary = o.summary.trim() || o.summarize(o.action, diff);
  const id = genId('ver');
  const checkpoint = o.checkpointName ?? null;
  await q.query(
    `INSERT INTO project_versions (id, project_id, version_num, base_version, is_checkpoint, created_at, data)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
    [
      id,
      o.projectId,
      o.versionNum,
      o.baseVersion,
      checkpoint !== null,
      nowIso(),
      JSON.stringify(
        versionBag({
          actor: o.actor,
          action: o.action,
          summary,
          checkpointName: checkpoint,
          touchedBlockIds: diff.blocks.map((b) => b.id),
          touchedKeys: o.bulk ? ['*'] : touchedKeysFromDiff(diff),
          addedCount: diff.addedCount,
          modifiedCount: diff.modifiedCount,
          removedCount: diff.removedCount,
          unconditionalReason: o.unconditionalReason ?? null,
        })
      ),
    ]
  );
  await q.query(
    'INSERT INTO project_version_payloads (version_id, snapshot, diff) VALUES ($1, $2::jsonb, $3::jsonb)',
    [id, JSON.stringify(o.snapshot), JSON.stringify(diff)]
  );
  return id;
}

export async function latestSnapshot(
  q: Queryable,
  projectId: string
): Promise<{ versionNum: number; snapshot: ProjectVersionSnapshot } | null> {
  const { rows } = await q.query(
    `SELECT v.version_num, p.snapshot
       FROM project_versions v JOIN project_version_payloads p ON p.version_id = v.id
      WHERE v.project_id = $1 ORDER BY v.version_num DESC LIMIT 1`,
    [projectId]
  );
  return rows[0]
    ? { versionNum: Number(rows[0].version_num), snapshot: rows[0].snapshot as ProjectVersionSnapshot }
    : null;
}
