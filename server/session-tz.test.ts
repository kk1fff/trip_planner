import test from 'node:test';
import assert from 'node:assert/strict';
import { openTestDb } from './testutil.js';

test('Sessions view a project in the PROJECT timezone unless the user pins another', async () => {
  const db = await openTestDb();
  try {
    const proj = await db.createProject({ name: 'Seoul', homeTimezone: 'Asia/Seoul', dates: [] });

    // a brand-new session on a project in another zone views the project zone
    const sess = await db.createSession(proj.id);
    assert.equal(sess.displayTimezone, 'Asia/Seoul');
    assert.equal(sess.displayTimezonePinned, false);

    // explicit choice pins; choosing the project zone again unpins
    const pinned = await db.updateSessionState(sess.sessionId, { displayTimezone: 'America/Los_Angeles' });
    assert.equal(pinned.displayTimezone, 'America/Los_Angeles');
    assert.equal(pinned.displayTimezonePinned, true);
    const unpinned = await db.updateSessionState(sess.sessionId, { displayTimezone: 'Asia/Seoul' });
    assert.equal(unpinned.displayTimezone, 'Asia/Seoul');
    assert.equal(unpinned.displayTimezonePinned, false);

    // changing the project zone moves unpinned sessions but not pinned ones
    const other = await db.createSession(proj.id);
    await db.updateSessionState(sess.sessionId, { displayTimezone: 'Europe/Paris' });
    await db.updateProject(proj.id, { homeTimezone: 'Asia/Tokyo' });
    assert.equal((await db.getSession(other.sessionId))?.displayTimezone, 'Asia/Tokyo');
    assert.equal((await db.getSession(sess.sessionId))?.displayTimezone, 'Europe/Paris');
    assert.equal((await db.getSnapshot(other.sessionId)).session.displayTimezone, 'Asia/Tokyo');

    // a session pinned to a zone the project then adopts goes back to following the project
    await db.updateProject(proj.id, { homeTimezone: 'Europe/Paris' });
    assert.equal((await db.getSession(sess.sessionId))?.displayTimezonePinned, false);
    await db.updateProject(proj.id, { homeTimezone: 'Asia/Tokyo' });
    assert.equal((await db.getSession(sess.sessionId))?.displayTimezone, 'Asia/Tokyo');

    // other session fields still update independently
    const policy = await db.updateSessionState(other.sessionId, { hotelTzPolicy: 'pin-local' });
    assert.equal(policy.hotelTzPolicy, 'pin-local');
    assert.equal(policy.displayTimezonePinned, false);
  } finally {
    await db.close();
  }
});
