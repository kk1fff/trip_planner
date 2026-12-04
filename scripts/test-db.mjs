#!/usr/bin/env node
// Usage: node scripts/test-db.mjs up|down
// Starts/stops the throwaway Postgres used by the tests. A no-op when TEST_DATABASE_URL is set
// (CI provides its own service container).
import { spawnSync } from 'node:child_process';
import net from 'node:net';

const cmd = process.argv[2] ?? 'up';
const FILE = 'docker-compose.test.yml';

if (process.env.TEST_DATABASE_URL) {
  console.log('TEST_DATABASE_URL is set; not managing a test database.');
  process.exit(0);
}

function portOpen(port) {
  return new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1');
    s.once('connect', () => (s.destroy(), resolve(true)));
    s.once('error', () => resolve(false));
  });
}

if (cmd === 'down') {
  process.exit(spawnSync('docker', ['compose', '-f', FILE, 'down', '-v'], { stdio: 'inherit' }).status ?? 1);
}

const r = spawnSync('docker', ['compose', '-f', FILE, 'up', '-d', '--wait'], { stdio: 'inherit' });
if (r.status !== 0) {
  if (await portOpen(54329)) {
    console.warn('docker compose failed, but something is listening on 54329; continuing.');
    process.exit(0);
  }
  console.error(
    '\nCould not start the test Postgres. Start Docker, or set TEST_DATABASE_URL to an admin ' +
      'connection string (e.g. postgres://trip:trip@127.0.0.1:5432/postgres).'
  );
  process.exit(1);
}
