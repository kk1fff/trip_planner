import type pg from 'pg';
import { toJson } from './json.js';
import type {
  DayHotel,
  MapSnapshotRecord,
  Project,
  ProjectVersionDetail,
  ProjectVersionSnapshot,
  ProjectVersionSummary,
  SessionState,
  Todo,
  TripBlock,
  VersionActor,
  VersionDiff,
} from '../../../shared/types.js';
import { summarizeVersionDiff } from '../../../shared/versioning.js';
import { normalizePlaces } from '../../../shared/places.js';
import { applyBlockPatch, buildNewBlock, type BlockPatch, type NewBlockInput } from '../../domain/blocks.js';
import { AGENT_FOCUS_TTL_MS, genId, isValidId, newSessionId, nowIso, SESSION_TTL_MS } from '../../domain/common.js';
import { buildHotel, type HotelFields, type HotelInput } from '../../domain/hotels.js';
import { normalizeMapSnapshotInput, type MapSnapshotInput } from '../../domain/mapSnapshot.js';
import {
  applyProjectPatch,
  buildNewProject,
  type ProjectPatch,
} from '../../domain/projects.js';
import { applySessionPatch, type SessionPatch } from '../../domain/sessions.js';
import type { NewTodoInput, TodoPatch } from '../../domain/todos.js';
import {
  NotFoundError,
  type CreateProjectInput,
  type LegacyClaim,
  type PlanInput,
  type PlanResult,
  type Precondition,
  type Store,
  type StoreHealth,
  type VersionFilters,
  type WriteMeta,
  type WriteResult,
} from '../types.js';
import { commit, lockAndCheck } from './commit.js';
import * as todos from './todos.js';
import type { Pools } from './pool.js';
import {
  blockBag,
  hotelBag,
  legacyProjectIds,
  mapBag,
  mapBlock,
  mapHotel,
  mapMapSnapshot,
  mapProject,
  mapSession,
  mapVersionSummary,
  sessionBag,
} from './rows.js';
import {
  buildSnapshot,
  insertBlockRow,
  insertHotelRow,
  insertVersion,
  latestSnapshot,
  loadBlocks,
  loadHotels,
  loadProject,
  pruneSessionSelections,
  resetProjectSessions,
  touchProject,
  updateProjectRow,
} from './tx.js';

import type { Presence, StoredPresence } from '../../domain/presence.js';

const SESSION_SELECT = `SELECT s.*, p.data->>'homeTimezone' AS home_timezone
  FROM sessions s JOIN projects p ON p.id = s.project_id`;

export class PostgresStore implements Store {
  private readonly pool: pg.Pool;

  constructor(
    private readonly pools: Pools,
    private readonly schemaVersion: number
  ) {
    this.pool = pools.main;
  }

  async health(): Promise<StoreHealth> {
    const { rows } = await this.pool.query('SHOW server_version_num');
    return { reachable: true, schemaVersion: this.schemaVersion, serverVersion: String(rows[0].server_version_num) };
  }

  async close(): Promise<void> {
    await this.pools.close();
  }

  // ---------------------------------------------------------------- reads

  async getProject(id: string): Promise<Project | null> {
    return loadProject(this.pool, id);
  }

  async getCurrentVersion(projectId: string): Promise<number | null> {
    const { rows } = await this.pool.query('SELECT current_version FROM projects WHERE id = $1', [projectId]);
    return rows[0] ? Number(rows[0].current_version) : null;
  }

  async listBlocks(projectId: string): Promise<TripBlock[]> {
    return loadBlocks(this.pool, projectId);
  }

  async getBlock(id: string): Promise<TripBlock | null> {
    const { rows } = await this.pool.query('SELECT * FROM blocks WHERE id = $1', [id]);
    return rows[0] ? mapBlock(rows[0]) : null;
  }

  async listHotels(projectId: string): Promise<DayHotel[]> {
    return loadHotels(this.pool, projectId);
  }

  async getHotel(id: string): Promise<DayHotel | null> {
    const { rows } = await this.pool.query('SELECT * FROM day_hotels WHERE id = $1', [id]);
    return rows[0] ? mapHotel(rows[0]) : null;
  }

  // ---------------------------------------------------------------- todos (not versioned content)

  listTodos(projectId: string): Promise<Todo[]> {
    return todos.listTodos(this.pool, projectId);
  }

  getTodo(id: string): Promise<Todo | null> {
    return todos.getTodo(this.pool, id);
  }

  createTodos(projectId: string, inputs: NewTodoInput[], actor: VersionActor): Promise<Todo[]> {
    return todos.createTodos(this.pool, projectId, inputs, actor);
  }

  updateTodo(todoId: string, baseVersion: number, patch: TodoPatch, actor: VersionActor): Promise<Todo | null> {
    return todos.updateTodo(this.pool, todoId, baseVersion, patch, actor);
  }

  deleteTodo(todoId: string, baseVersion: number): Promise<Todo | null> {
    return todos.deleteTodo(this.pool, todoId, baseVersion);
  }

  async listVersions(projectId: string, filters?: VersionFilters): Promise<ProjectVersionSummary[]> {
    const limit = filters?.limit && filters.limit > 0 ? Math.floor(filters.limit) : null;
    const { rows } = await this.pool.query(
      `SELECT * FROM project_versions
        WHERE project_id = $1
          AND ($2::text IS NULL OR data->>'actor' = $2)
          AND (NOT $3::boolean OR is_checkpoint)
          AND ($4::text IS NULL OR data->'touchedBlockIds' ? $4)
        ORDER BY version_num DESC
        LIMIT $5`,
      [projectId, filters?.actor ?? null, Boolean(filters?.checkpointsOnly), filters?.blockId ?? null, limit]
    );
    return rows.map(mapVersionSummary);
  }

  async getVersion(projectId: string, versionId: string): Promise<ProjectVersionDetail | null> {
    const { rows } = await this.pool.query(
      `SELECT v.*, p.snapshot, p.diff
         FROM project_versions v JOIN project_version_payloads p ON p.version_id = v.id
        WHERE v.id = $1 AND v.project_id = $2`,
      [versionId, projectId]
    );
    if (!rows[0]) return null;
    return {
      ...mapVersionSummary(rows[0]),
      snapshot: rows[0].snapshot as ProjectVersionSnapshot,
      diff: rows[0].diff as VersionDiff,
    };
  }

  async getLatestVersion(projectId: string): Promise<ProjectVersionSummary | null> {
    const { rows } = await this.pool.query(
      'SELECT * FROM project_versions WHERE project_id = $1 ORDER BY version_num DESC LIMIT 1',
      [projectId]
    );
    return rows[0] ? mapVersionSummary(rows[0]) : null;
  }

  // ---------------------------------------------------------------- project writes

  async updateProject(
    pre: Precondition,
    projectId: string,
    patch: ProjectPatch,
    meta: WriteMeta
  ): Promise<WriteResult & { project: Project }> {
    const { result, newVersion } = await commit(this.pool, {
      pre,
      projectId,
      meta,
      touch: ['project'],
      apply: (tx) => this.applyProjectUpdate(tx, projectId, patch),
    });
    return { newVersion, project: result };
  }

  /** Applies a project patch inside a transaction (also used by plan replacement). */
  private async applyProjectUpdate(tx: pg.PoolClient, projectId: string, patch: ProjectPatch): Promise<Project> {
    const current = await loadProject(tx, projectId);
    if (!current) throw new NotFoundError(`Project "${projectId}" not found.`);
    const f = applyProjectPatch(current, patch);
    await updateProjectRow(tx, projectId, f);
    // A session pinned to the zone the project just adopted is effectively following it again.
    if (f.homeTimezone !== current.homeTimezone) {
      await tx.query(
        `UPDATE sessions SET data = jsonb_set(data, '{displayTimezonePinned}', 'false'::jsonb)
          WHERE project_id = $1 AND data->>'displayTimezone' = $2`,
        [projectId, f.homeTimezone]
      );
    }
    return (await loadProject(tx, projectId))!;
  }

  async deleteProject(pre: Precondition, projectId: string): Promise<boolean> {
    const tx = await this.pool.connect();
    try {
      await tx.query('BEGIN');
      try {
        await lockAndCheck(tx, projectId, pre, '*');
        await tx.query('DELETE FROM projects WHERE id = $1', [projectId]);
        await tx.query('COMMIT');
        return true;
      } catch (err) {
        await tx.query('ROLLBACK').catch(() => {});
        if (err instanceof NotFoundError) return false;
        throw err;
      }
    } finally {
      tx.release();
    }
  }

  async createBlock(
    pre: Precondition,
    projectId: string,
    input: NewBlockInput,
    meta: WriteMeta
  ): Promise<WriteResult & { block: TripBlock }> {
    const fields = buildNewBlock(input);
    const { result, newVersion } = await commit(this.pool, {
      pre,
      projectId,
      meta,
      touch: [],
      apply: async (tx) => {
        const id = await insertBlockRow(tx, projectId, fields);
        await touchProject(tx, projectId);
        const { rows } = await tx.query('SELECT * FROM blocks WHERE id = $1', [id]);
        return mapBlock(rows[0]);
      },
    });
    return { newVersion, block: result };
  }

  async updateBlock(
    pre: Precondition,
    blockId: string,
    patch: BlockPatch,
    meta: WriteMeta
  ): Promise<(WriteResult & { block: TripBlock }) | null> {
    const owner = await this.pool.query('SELECT project_id FROM blocks WHERE id = $1', [blockId]);
    if (!owner.rows[0]) return null;
    const projectId = String(owner.rows[0].project_id);
    const { result, newVersion } = await commit(this.pool, {
      pre,
      projectId,
      meta,
      touch: [`blk:${blockId}`],
      apply: async (tx) => {
        const cur = await tx.query('SELECT * FROM blocks WHERE id = $1 FOR UPDATE', [blockId]);
        if (!cur.rows[0]) throw new NotFoundError('Block not found');
        const f = applyBlockPatch(mapBlock(cur.rows[0]), patch);
        const now = nowIso();
        await tx.query(
          'UPDATE blocks SET start_utc = $2, end_utc = $3, updated_at = $4, data = $5::jsonb WHERE id = $1',
          [blockId, f.startUtc, f.endUtc, now, toJson(blockBag(f))]
        );
        await touchProject(tx, projectId, now);
        const { rows } = await tx.query('SELECT * FROM blocks WHERE id = $1', [blockId]);
        return mapBlock(rows[0]);
      },
    });
    return { newVersion, block: result };
  }

  async deleteBlock(
    pre: Precondition,
    blockId: string,
    meta: WriteMeta
  ): Promise<(WriteResult & { projectId: string }) | null> {
    const owner = await this.pool.query('SELECT project_id FROM blocks WHERE id = $1', [blockId]);
    if (!owner.rows[0]) return null;
    const projectId = String(owner.rows[0].project_id);
    const { newVersion } = await commit(this.pool, {
      pre,
      projectId,
      meta,
      touch: [`blk:${blockId}`],
      apply: async (tx) => {
        await tx.query('DELETE FROM blocks WHERE id = $1', [blockId]);
        await touchProject(tx, projectId);
        await pruneSessionSelections(tx, projectId, { nodeKey: `blk:${blockId}`, blockId });
      },
    });
    return { newVersion, projectId };
  }

  /** Inserts or updates the (project, slot, date) hotel; extends the project's dates if needed. */
  private async upsertHotelTx(tx: pg.PoolClient, projectId: string, f: HotelFields): Promise<string> {
    const found = await tx.query(
      'SELECT id FROM day_hotels WHERE project_id = $1 AND slot = $2 AND local_date = $3',
      [projectId, f.slot, f.localDate]
    );
    const now = nowIso();
    let id: string;
    if (found.rows[0]) {
      id = String(found.rows[0].id);
      await tx.query(
        'UPDATE day_hotels SET instant_utc = $2, updated_at = $3, data = $4::jsonb WHERE id = $1',
        [id, f.instantUtc, now, toJson(hotelBag(f))]
      );
    } else {
      id = await insertHotelRow(tx, projectId, f, { updatedAt: now });
    }
    const proj = (await loadProject(tx, projectId))!;
    if (!proj.dates.includes(f.localDate)) {
      await this.applyProjectUpdate(tx, projectId, { dates: [...proj.dates, f.localDate] });
    } else {
      await touchProject(tx, projectId, now);
    }
    return id;
  }

  async upsertDayHotel(
    pre: Precondition,
    projectId: string,
    input: HotelInput,
    meta: WriteMeta
  ): Promise<WriteResult & { hotel: DayHotel }> {
    const proj = await loadProject(this.pool, projectId);
    if (!proj) throw new NotFoundError(`Project "${projectId}" not found.`);
    const fields = buildHotel(input, proj.homeTimezone);
    const { result, newVersion } = await commit(this.pool, {
      pre,
      projectId,
      meta,
      touch: async (tx) => {
        const found = await tx.query(
          'SELECT id FROM day_hotels WHERE project_id = $1 AND slot = $2 AND local_date = $3',
          [projectId, fields.slot, fields.localDate]
        );
        const p = await loadProject(tx, projectId);
        const keys: string[] = found.rows[0] ? [`hotel:${found.rows[0].id}`] : [];
        if (p && !p.dates.includes(fields.localDate)) keys.push('project');
        return keys;
      },
      apply: async (tx) => {
        const id = await this.upsertHotelTx(tx, projectId, fields);
        const { rows } = await tx.query('SELECT * FROM day_hotels WHERE id = $1', [id]);
        return mapHotel(rows[0]);
      },
    });
    return { newVersion, hotel: result };
  }

  async deleteDayHotel(
    pre: Precondition,
    hotelId: string,
    meta: WriteMeta
  ): Promise<(WriteResult & { projectId: string }) | null> {
    const owner = await this.pool.query('SELECT project_id FROM day_hotels WHERE id = $1', [hotelId]);
    if (!owner.rows[0]) return null;
    const projectId = String(owner.rows[0].project_id);
    const { newVersion } = await commit(this.pool, {
      pre,
      projectId,
      meta,
      touch: [`hotel:${hotelId}`],
      apply: async (tx) => {
        await tx.query('DELETE FROM day_hotels WHERE id = $1', [hotelId]);
        await pruneSessionSelections(tx, projectId, { nodeKey: `hotel:${hotelId}` });
      },
    });
    return { newVersion, projectId };
  }

  async replacePlan(
    pre: Precondition,
    projectId: string,
    plan: PlanInput,
    metaIn?: Partial<WriteMeta>
  ): Promise<PlanResult> {
    if (!Array.isArray(plan?.blocks)) throw new Error('plan.blocks must be an array.');
    const actor = metaIn?.actor ?? plan.actor ?? 'agent';
    const meta: WriteMeta = {
      actor,
      action: metaIn?.action ?? (actor === 'agent' ? 'mcp:build_full_plan' : 'replace_plan'),
      summary: metaIn?.summary,
    };
    const { result, newVersion } = await commit(this.pool, {
      pre,
      projectId,
      meta,
      touch: '*',
      bulk: true,
      summary: async (tx) => {
        const p = await loadProject(tx, projectId);
        const nb = (await loadBlocks(tx, projectId)).length;
        const nh = (await loadHotels(tx, projectId)).length;
        return `Built full plan "${p?.name}" (${nb} blocks, ${nh} hotels)`;
      },
      apply: async (tx) => {
        await this.applyProjectUpdate(tx, projectId, {
          name: plan.name,
          description: plan.description,
          homeTimezone: plan.homeTimezone,
          dates: plan.dates,
        });
        if (plan.clearExisting !== false) {
          await tx.query('DELETE FROM blocks WHERE project_id = $1', [projectId]);
          if (plan.hotels) await tx.query('DELETE FROM day_hotels WHERE project_id = $1', [projectId]);
        }
        if (plan.hotels) {
          for (const h of plan.hotels) {
            const proj = (await loadProject(tx, projectId))!;
            await this.upsertHotelTx(tx, projectId, buildHotel(h, proj.homeTimezone));
          }
        }
        for (const b of plan.blocks) {
          await insertBlockRow(tx, projectId, buildNewBlock({ ...b, updatedBy: actor }));
        }
        await touchProject(tx, projectId);
        if (plan.homeTimezone || plan.clearExisting !== false) await resetProjectSessions(tx, projectId);
        return {
          project: (await loadProject(tx, projectId))!,
          blocks: await loadBlocks(tx, projectId),
          hotels: await loadHotels(tx, projectId),
        };
      },
    });
    return { newVersion, ...result };
  }

  async restoreVersion(
    pre: Precondition,
    projectId: string,
    versionId: string,
    meta: WriteMeta & { actionOverride?: 'restore_version' | 'undo' | 'redo' }
  ): Promise<WriteResult & { restoredVersion: ProjectVersionDetail; newVersionSummary: ProjectVersionSummary }> {
    const target = await this.getVersion(projectId, versionId);
    if (!target) throw new NotFoundError(`Version "${versionId}" not found for project "${projectId}".`);
    const snap = target.snapshot;
    const actor = meta.actor;
    const action =
      actor === 'agent'
        ? 'mcp:restore_version'
        : meta.actionOverride === 'undo' || meta.actionOverride === 'redo'
          ? meta.actionOverride
          : 'restore_version';
    const prefix =
      action === 'undo'
        ? `Undid to v${target.versionNum}`
        : action === 'redo'
          ? `Redid to v${target.versionNum}`
          : `Restored from v${target.versionNum}`;
    const summary = `${prefix}${target.checkpointName ? ` (${target.checkpointName})` : ''}`;

    const { newVersion } = await commit(this.pool, {
      pre,
      projectId,
      meta: { actor, action, summary },
      touch: '*',
      bulk: true,
      apply: async (tx) => {
        await updateProjectRow(tx, projectId, {
          name: snap.project.name,
          description: snap.project.description,
          homeTimezone: snap.project.homeTimezone,
          dates: snap.project.dates,
        });
        await tx.query('DELETE FROM blocks WHERE project_id = $1', [projectId]);
        await tx.query('DELETE FROM day_hotels WHERE project_id = $1', [projectId]);
        for (const b of snap.blocks) {
          await insertBlockRow(
            tx,
            projectId,
            {
              kind: b.kind,
              startUtc: b.startUtc,
              endUtc: b.endUtc,
              topic: b.topic,
              location: b.location,
              address: b.address,
              lat: b.lat,
              lng: b.lng,
              category: b.category,
              travelMode: b.travelMode,
              durationText: b.durationText,
              costEstimate: b.costEstimate,
              notes: b.notes,
              places: normalizePlaces(b.places),
              updatedBy: b.updatedBy,
            },
            { id: b.id, createdAt: b.createdAt, updatedAt: b.updatedAt }
          );
        }
        for (const h of snap.hotels) {
          await insertHotelRow(
            tx,
            projectId,
            {
              slot: h.slot,
              localDate: h.localDate,
              localTimezone: h.localTimezone,
              localTime: h.localTime,
              instantUtc: h.instantUtc,
              name: h.name,
              location: h.location,
              address: h.address,
              lat: h.lat,
              lng: h.lng,
              notes: h.notes,
            },
            { id: h.id, updatedAt: h.updatedAt }
          );
        }
        await resetProjectSessions(tx, projectId);
      },
    });
    const newVersionSummary = (await this.getLatestVersion(projectId))!;
    return { newVersion, restoredVersion: target, newVersionSummary };
  }

  // ---------------------------------------------------------------- creation

  async createProject(input: CreateProjectInput): Promise<Project> {
    const f = buildNewProject(input);
    const id = crypto.randomUUID();
    const actor = input.actor ?? 'user';
    const tx = await this.pool.connect();
    try {
      await tx.query('BEGIN');
      try {
        await this.insertProject(tx, id, f);
        const snapshot = await buildSnapshot(tx, id);
        await insertVersion(tx, {
          projectId: id,
          versionNum: 1,
          baseVersion: null,
          actor,
          action: actor === 'agent' ? 'mcp:create_project' : 'create_project',
          summary: `Created project "${f.name}"`,
          prevSnapshot: null,
          snapshot,
          summarize: summarizeVersionDiff,
        });
        await tx.query('COMMIT');
      } catch (err) {
        await tx.query('ROLLBACK').catch(() => {});
        throw err;
      }
    } finally {
      tx.release();
    }
    return (await this.getProject(id))!;
  }

  private async insertProject(
    tx: pg.PoolClient,
    id: string,
    f: { name: string; description: string; homeTimezone: string; dates: string[] }
  ): Promise<void> {
    const now = nowIso();
    await tx.query(
      'INSERT INTO projects (id, current_version, created_at, updated_at, data) VALUES ($1, 1, $2, $2, $3::jsonb)',
      [id, now, toJson({ v: 1, name: f.name, description: f.description, homeTimezone: f.homeTimezone, dates: f.dates })]
    );
  }

  async branchProject(sourceProjectId: string, versionId: string, newName?: string): Promise<Project> {
    const src = await this.getProject(sourceProjectId);
    if (!src) throw new NotFoundError('Source project not found.');
    const target = await this.getVersion(sourceProjectId, versionId);
    if (!target) throw new NotFoundError('Source version not found.');
    const snap = target.snapshot;
    const name = newName?.trim() || `${snap.project.name} (from v${target.versionNum})`;
    const f = buildNewProject({
      name,
      description: snap.project.description,
      homeTimezone: snap.project.homeTimezone,
      dates: snap.project.dates,
    });
    const id = crypto.randomUUID();

    const tx = await this.pool.connect();
    try {
      await tx.query('BEGIN');
      try {
        await this.insertProject(tx, id, f);
        const blockMap = new Map<string, string>();
        for (const b of snap.blocks) {
          blockMap.set(b.id, await insertBlockRow(tx, id, buildNewBlock({ ...b })));
        }
        // Todos are not versioned: the branch gets the source's todos as they are now, re-linked
        // to the copied blocks (a todo whose block is not in that version becomes project-wide).
        await todos.copyTodos(tx, sourceProjectId, id, blockMap);
        for (const h of snap.hotels) {
          await this.upsertHotelTx(tx, id, buildHotel(h, f.homeTimezone));
        }
        await touchProject(tx, id);
        const snapshot = await buildSnapshot(tx, id);
        await insertVersion(tx, {
          projectId: id,
          versionNum: 1,
          baseVersion: null,
          actor: 'user',
          action: 'branch_version',
          summary: `Branched from "${src.name}" v${target.versionNum}`,
          checkpointName: `Branched from v${target.versionNum}`,
          prevSnapshot: null,
          snapshot,
          summarize: summarizeVersionDiff,
        });
        await tx.query('COMMIT');
      } catch (err) {
        await tx.query('ROLLBACK').catch(() => {});
        throw err;
      }
    } finally {
      tx.release();
    }
    return (await this.getProject(id))!;
  }

  async saveCheckpoint(
    projectId: string,
    input: { checkpointName: string | null; versionId?: string }
  ): Promise<ProjectVersionSummary> {
    const cleaned = input.checkpointName?.trim() ? input.checkpointName.trim().slice(0, 80) : null;
    const target = input.versionId
      ? await this.pool.query('SELECT id FROM project_versions WHERE id = $1 AND project_id = $2', [input.versionId, projectId])
      : await this.pool.query(
          'SELECT id FROM project_versions WHERE project_id = $1 ORDER BY version_num DESC LIMIT 1',
          [projectId]
        );
    if (!target.rows[0]) throw new NotFoundError('Target version not found.');
    const { rows } = await this.pool.query(
      `UPDATE project_versions
          SET is_checkpoint = $2::boolean,
              data = jsonb_set(data, '{checkpointName}', COALESCE(to_jsonb($3::text), 'null'::jsonb))
        WHERE id = $1 RETURNING *`,
      [target.rows[0].id, cleaned !== null, cleaned]
    );
    return mapVersionSummary(rows[0]);
  }

  // ---------------------------------------------------------------- sessions

  async getSession(raw: string | undefined | null): Promise<SessionState | null> {
    if (!isValidId(raw)) return null;
    const { rows } = await this.pool.query(`${SESSION_SELECT} WHERE s.session_id = $1`, [raw]);
    if (!rows[0]) return null;
    if (Number(rows[0].expires_at) <= Date.now()) return null;
    return mapSession(rows[0]);
  }

  async createSession(projectId: string): Promise<SessionState> {
    const proj = await this.getProject(projectId);
    if (!proj) throw new NotFoundError(`Project "${projectId}" not found.`);
    const id = newSessionId();
    const now = nowIso();
    await this.pool.query(
      `INSERT INTO sessions (session_id, project_id, expires_at, created_at, updated_at, data)
       VALUES ($1, $2, $3, $4, $4, $5::jsonb)`,
      [
        id,
        proj.id,
        Date.now() + SESSION_TTL_MS,
        now,
        toJson(
          sessionBag({
            displayTimezone: proj.homeTimezone,
            displayTimezonePinned: false,
            hotelTzPolicy: 'follow-tz',
            selectedNodes: [],
            activeBlockId: null,
            lastUserSeenAt: now,
          })
        ),
      ]
    );
    return (await this.getSession(id))!;
  }

  async touchSession(sessionId: string): Promise<boolean> {
    return (await this.renewSession(sessionId)) !== 'gone';
  }

  async renewSession(sessionId: string): Promise<'renewed' | 'fresh' | 'gone'> {
    const { rows } = await this.pool.query('SELECT expires_at FROM sessions WHERE session_id = $1', [sessionId]);
    const now = Date.now();
    if (!rows[0] || Number(rows[0].expires_at) <= now) return 'gone';
    // Writes are throttled: nothing is written unless at least a minute has been used up.
    if (Number(rows[0].expires_at) > now + SESSION_TTL_MS - 60_000) return 'fresh';
    await this.pool.query(
      `UPDATE sessions
          SET expires_at = $2, data = jsonb_set(data, '{lastUserSeenAt}', to_jsonb($3::text))
        WHERE session_id = $1`,
      [sessionId, now + SESSION_TTL_MS, nowIso()]
    );
    return 'renewed';
  }

  async deleteSession(sessionId: string): Promise<void> {
    await this.pool.query('DELETE FROM sessions WHERE session_id = $1', [sessionId]);
  }

  async purgeExpiredSessions(): Promise<number> {
    const res = await this.pool.query('DELETE FROM sessions WHERE expires_at <= $1', [Date.now()]);
    return res.rowCount ?? 0;
  }

  async listProjectSessions(projectId: string): Promise<SessionState[]> {
    const { rows } = await this.pool.query(
      `${SESSION_SELECT} WHERE s.project_id = $1 AND s.expires_at > $2 ORDER BY s.created_at, s.session_id`,
      [projectId, Date.now()]
    );
    return rows.map(mapSession);
  }

  async updateSessionState(sessionId: string, patch: SessionPatch): Promise<SessionState> {
    const current = await this.getSession(sessionId);
    if (!current) throw new NotFoundError('Session not found or expired.');
    const project = await this.getProject(current.projectId);
    const [blocks, hotels] = await Promise.all([this.listBlocks(current.projectId), this.listHotels(current.projectId)]);
    let activeBlockProjectId: string | null = null;
    if (typeof patch.activeBlockId === 'string') {
      const b = await this.pool.query('SELECT project_id FROM blocks WHERE id = $1', [patch.activeBlockId]);
      activeBlockProjectId = b.rows[0] ? String(b.rows[0].project_id) : null;
    }
    const f = applySessionPatch(current, patch, {
      projectHomeTimezone: project?.homeTimezone ?? current.displayTimezone,
      validBlockIds: new Set(blocks.map((b) => `blk:${b.id}`)),
      validHotelIds: new Set(hotels.map((h) => `hotel:${h.id}`)),
      activeBlockProjectId,
    });
    await this.pool.query(
      `UPDATE sessions SET data = data || $2::jsonb, updated_at = $3 WHERE session_id = $1`,
      [
        current.sessionId,
        toJson({
          displayTimezone: f.displayTimezone,
          displayTimezonePinned: f.displayTimezonePinned,
          hotelTzPolicy: f.hotelTzPolicy,
          selectedNodes: f.selectedNodes,
          activeBlockId: f.activeBlockId,
        }),
        nowIso(),
      ]
    );
    return (await this.getSession(current.sessionId))!;
  }

  async setAgentFocus(sessionId: string, focus: { nodeKeys: string[]; message: string } | null): Promise<void> {
    const now = Date.now();
    const value = focus
      ? toJson({ nodeKeys: focus.nodeKeys, message: focus.message, setAt: new Date(now).toISOString(), expiresAt: now + AGENT_FOCUS_TTL_MS })
      : 'null';
    const res = await this.pool.query(
      `UPDATE sessions SET data = jsonb_set(data, '{agentFocus}', $2::jsonb) WHERE session_id = $1 AND expires_at > $3`,
      [sessionId, value, now]
    );
    if (!res.rowCount) throw new NotFoundError('Session not found or expired.');
  }

  async markAgentSeen(sessionId: string): Promise<boolean> {
    const now = Date.now();
    const res = await this.pool.query(
      `UPDATE sessions
          SET data = jsonb_set(data, '{lastAgentSeenAt}', to_jsonb($2::text))
        WHERE session_id = $1 AND expires_at > $3
          AND (data->>'lastAgentSeenAt' IS NULL OR (data->>'lastAgentSeenAt')::timestamptz < to_timestamp($4::double precision / 1000))`,
      [sessionId, new Date(now).toISOString(), now, now - 10_000]
    );
    return (res.rowCount ?? 0) > 0;
  }

  async setSessionPresence(sessionId: string, presence: Presence): Promise<void> {
    // Two separate keys under `data`, set with jsonb_set so a concurrent state PATCH
    // (which merges other keys) can never overwrite them, nor they it.
    const res = await this.pool.query(
      `UPDATE sessions
          SET data = jsonb_set(jsonb_set(data, '{presence}', $2::jsonb), '{presenceAt}', to_jsonb($3::bigint))
        WHERE session_id = $1 AND expires_at > $4`,
      [sessionId, toJson(presence), Date.now(), Date.now()]
    );
    if (!res.rowCount) throw new NotFoundError('Session not found or expired.');
  }

  async getSessionPresence(sessionId: string): Promise<StoredPresence | null> {
    const { rows } = await this.pool.query(
      `SELECT data->'presence' AS presence, data->'presenceAt' AS presence_at
         FROM sessions WHERE session_id = $1 AND expires_at > $2`,
      [sessionId, Date.now()]
    );
    const row = rows[0];
    if (!row || !row.presence) return null;
    return { presence: row.presence as Presence, receivedAt: Number(row.presence_at) || 0 };
  }

  async claimLegacySessionKey(rawKey: string): Promise<LegacyClaim | null> {
    if (!isValidId(rawKey)) return null;
    const { rows } = await this.pool.query('DELETE FROM legacy_session_keys WHERE old_key = $1 RETURNING *', [rawKey]);
    if (!rows[0]) return null;
    const ids: string[] = [];
    for (const id of legacyProjectIds(rows[0])) if (await this.getProject(id)) ids.push(id);
    const active = String(rows[0].active_project_id);
    if (!(await this.getProject(active))) {
      if (ids.length === 0) return null;
      return { activeProjectId: ids[0], projectIds: ids };
    }
    return { activeProjectId: active, projectIds: ids };
  }

  async upsertMapSnapshot(sessionId: string, input: MapSnapshotInput): Promise<MapSnapshotRecord> {
    const session = await this.getSession(sessionId);
    if (!session) throw new NotFoundError('Session not found or expired.');
    const proj = await this.getProject(session.projectId);
    if (!proj) throw new NotFoundError('Project not found.');
    const n = normalizeMapSnapshotInput(input);
    const now = nowIso();
    await this.pool.query(
      `INSERT INTO session_map_snapshots (session_id, project_id, image_base64, updated_at, data)
       VALUES ($1, $2, $3, $4, $5::jsonb)
       ON CONFLICT (session_id) DO UPDATE SET
         project_id = EXCLUDED.project_id, image_base64 = EXCLUDED.image_base64,
         updated_at = EXCLUDED.updated_at, data = EXCLUDED.data`,
      [
        session.sessionId,
        proj.id,
        n.imageBase64,
        now,
        toJson(mapBag({ width: n.width, height: n.height, zoom: n.zoom, center: n.center, bounds: n.bounds, drawings: n.drawings })),
      ]
    );
    return {
      sessionId: session.sessionId,
      projectId: proj.id,
      imageBase64: n.imageBase64,
      mimeType: n.mimeType,
      width: n.width,
      height: n.height,
      zoom: n.zoom,
      center: n.center,
      bounds: n.bounds,
      drawings: n.drawings,
      updatedAt: now,
    };
  }

  async getMapSnapshot(sessionId: string): Promise<MapSnapshotRecord | null> {
    const { rows } = await this.pool.query('SELECT * FROM session_map_snapshots WHERE session_id = $1', [sessionId]);
    return rows[0] ? mapMapSnapshot(rows[0]) : null;
  }
}

export { genId };
