import type { AppSnapshot } from '../shared/types.js';
import { mintVersionToken } from './auth.js';
import type { Store } from './store/index.js';

/**
 * Composes the UI state bundle from small store reads. It has no side effects: baseline
 * versions are created with the project, never as a side effect of reading (design doc, section 9).
 */
export async function getSnapshot(store: Store, sessionId: string): Promise<AppSnapshot> {
  const session = await store.getSession(sessionId);
  if (!session) throw new Error('Session not found or expired.');
  const project = await store.getProject(session.projectId);
  if (!project) throw new Error('Project not found.');
  // The version is read BEFORE the content: if a write lands in between, the token is older than
  // the content (at worst a spurious conflict), never newer (which would let a stale edit through).
  const version = await store.getCurrentVersion(project.id);
  const [blocks, hotels, todos, latest] = await Promise.all([
    store.listBlocks(project.id),
    store.listHotels(project.id),
    store.listTodos(project.id),
    store.getLatestVersion(project.id),
  ]);
  const current = version ?? latest?.versionNum ?? 1;
  return {
    session,
    project,
    blocks,
    hotels,
    todos,
    currentVersionNum: latest?.versionNum ?? current,
    latestVersionActor: latest?.actor ?? null,
    latestVersionAt: latest?.createdAt ?? null,
    versionToken: mintVersionToken(project.id, current),
    serverNow: Date.now(),
  };
}
