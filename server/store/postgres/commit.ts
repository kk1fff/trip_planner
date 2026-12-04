import type pg from 'pg';
import { summarizeVersionDiff } from '../../../shared/versioning.js';
import { ConflictError, NotFoundError, type Precondition, type WriteMeta } from '../types.js';
import { buildSnapshot, insertVersion, latestSnapshot } from './tx.js';
import { versionTouchedKeys } from './rows.js';

/**
 * THE write path for project content (design doc, section 6.3).
 *
 * One transaction does: lock the project row, check the precondition, apply the change, bump
 * `current_version`, and append the history row. Nothing else may change blocks, hotels or
 * project data, so a write can neither skip the check nor leave a half-recorded version.
 */

export type TouchSpec = string[] | '*';

export interface CommitOpts<T> {
  pre: Precondition;
  projectId: string;
  /**
   * What this write changes, as conflict keys (`blk:<id>`, `hotel:<id>`, `project`) or `'*'` for
   * a bulk change. A write whose base is older than the current version still goes through when
   * none of the intervening versions touched the same keys.
   */
  touch: TouchSpec | ((tx: pg.PoolClient) => Promise<TouchSpec>);
  meta: WriteMeta;
  /** Bulk operations record `*` so any later writer based on an older version conflicts. */
  bulk?: boolean;
  /** Overrides the default version summary (diff-based). May inspect the final state. */
  summary?: string | ((tx: pg.PoolClient) => Promise<string>);
  apply: (tx: pg.PoolClient) => Promise<T>;
}

export interface CommitResult<T> {
  result: T;
  newVersion: number;
}

export async function commit<T>(pool: pg.Pool, opts: CommitOpts<T>): Promise<CommitResult<T>> {
  const tx = await pool.connect();
  try {
    await tx.query('BEGIN');
    try {
      const out = await commitInTx(tx, opts);
      await tx.query('COMMIT');
      return out;
    } catch (err) {
      await tx.query('ROLLBACK').catch(() => {});
      throw err;
    }
  } finally {
    tx.release();
  }
}

/** Locks the project row and checks the precondition. Returns the current version. */
export async function lockAndCheck(
  tx: pg.PoolClient,
  projectId: string,
  pre: Precondition,
  touch: TouchSpec | ((tx: pg.PoolClient) => Promise<TouchSpec>)
): Promise<number> {
  const locked = await tx.query('SELECT current_version FROM projects WHERE id = $1 FOR UPDATE', [
    projectId,
  ]);
  if (locked.rows.length === 0) throw new NotFoundError(`Project "${projectId}" not found.`);
  const current = Number(locked.rows[0].current_version);
  const spec = typeof touch === 'function' ? await touch(tx) : touch;
  if (!('unconditional' in pre)) await assertPrecondition(tx, projectId, pre.baseVersion, current, spec);
  return current;
}

export async function commitInTx<T>(tx: pg.PoolClient, opts: CommitOpts<T>): Promise<CommitResult<T>> {
  const { projectId, pre } = opts;
  const current = await lockAndCheck(tx, projectId, pre, opts.touch);

  const prev = await latestSnapshot(tx, projectId);
  const result = await opts.apply(tx);

  const newVersion = current + 1;
  const snapshot = await buildSnapshot(tx, projectId);
  await insertVersion(tx, {
    projectId,
    versionNum: newVersion,
    baseVersion: 'unconditional' in pre ? null : pre.baseVersion,
    actor: opts.meta.actor,
    action: opts.meta.action,
    summary:
      (typeof opts.summary === 'function' ? await opts.summary(tx) : opts.summary) ??
      opts.meta.summary ??
      '',
    prevSnapshot: prev?.snapshot ?? null,
    snapshot,
    bulk: opts.bulk,
    unconditionalReason: 'unconditional' in pre ? pre.reason : null,
    summarize: summarizeVersionDiff,
  });
  await tx.query('UPDATE projects SET current_version = $2 WHERE id = $1', [projectId, newVersion]);
  return { result, newVersion };
}

async function assertPrecondition(
  tx: pg.PoolClient,
  projectId: string,
  base: number,
  current: number,
  touch: TouchSpec
): Promise<void> {
  if (!Number.isInteger(base) || base < 0 || base > current) {
    throw new ConflictError(
      `Stale or invalid base version ${base}; the project is at version ${current}.`,
      current
    );
  }
  if (base === current) return;
  if (touch === '*') {
    throw new ConflictError(
      `The project changed since version ${base} (now ${current}); re-read it and retry.`,
      current
    );
  }
  // Rebase rule: allowed only if every intervening version touched different things.
  const { rows } = await tx.query(
    'SELECT * FROM project_versions WHERE project_id = $1 AND version_num > $2 ORDER BY version_num',
    [projectId, base]
  );
  if (rows.length !== current - base) {
    throw new ConflictError(
      `History since version ${base} is incomplete; re-read the project and retry.`,
      current
    );
  }
  const mine = new Set(touch);
  for (const row of rows) {
    const keys = versionTouchedKeys(row);
    if (keys.includes('*') || keys.some((k) => mine.has(k))) {
      throw new ConflictError(
        `The project changed since version ${base} (now ${current}) in a way that overlaps this edit; re-read it and retry.`,
        current
      );
    }
  }
}
