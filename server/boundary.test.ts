import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

/**
 * The store boundary (design doc, section 6) is enforced by these checks rather than by
 * convention: application code can reach persistence only through `server/store/index.ts`,
 * and every project-content write in the contract takes a `Precondition` first.
 */

const SERVER = path.resolve(import.meta.dirname);
const isTest = (f: string) => /\.test\.ts$/.test(f) || path.basename(f) === 'testutil.ts' || path.basename(f) === 'legacy-fixture.ts';

function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? walk(p) : p.endsWith('.ts') ? [p] : [];
  });
}

function importsOf(file: string): string[] {
  const src = fs.readFileSync(file, 'utf8');
  const out: string[] = [];
  for (const m of src.matchAll(/(?:^|\n)\s*(?:import|export)\s[^;]*?from\s+['"]([^'"]+)['"]|(?:^|\n)\s*import\s+['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)|require\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    out.push(m[1] ?? m[2] ?? m[3] ?? m[4]);
  }
  return out;
}

const files = walk(SERVER);
const insideStore = (f: string) => f.startsWith(path.join(SERVER, 'store') + path.sep);

test('Boundary: only the store imports a database driver', () => {
  const offenders: string[] = [];
  for (const f of files) {
    if (insideStore(f) || isTest(f)) continue;
    for (const spec of importsOf(f)) {
      if (spec === 'pg' || spec.startsWith('pg/') || spec === 'node:sqlite' || spec === 'sqlite3' || spec === 'better-sqlite3') {
        offenders.push(`${path.relative(SERVER, f)} imports ${spec}`);
      }
    }
  }
  assert.deepEqual(offenders, []);
});

test('Boundary: outside the store, persistence is reachable only through store/index', () => {
  const offenders: string[] = [];
  for (const f of files) {
    if (insideStore(f)) continue;
    for (const spec of importsOf(f)) {
      if (!spec.startsWith('.')) continue;
      const target = path.resolve(path.dirname(f), spec.replace(/\.js$/, ''));
      const rel = path.relative(path.join(SERVER, 'store'), target);
      if (rel.startsWith('..')) continue; // not inside store/
      const allowed =
        rel === 'index' || rel === '' || rel === 'errors' || rel === 'types' ||
        // the one place that unit-tests a store internal (the startup version check)
        (path.basename(f) === 'portability.test.ts' && rel === path.join('postgres', 'pool'));
      if (!allowed) offenders.push(`${path.relative(SERVER, f)} imports ${spec}`);
    }
  }
  assert.deepEqual(offenders, []);
});

test('Boundary: domain logic and shared code stay pure (no IO, no store, no drivers)', () => {
  const offenders: string[] = [];
  const pureFiles = [...walk(path.join(SERVER, 'domain')), ...walk(path.resolve(SERVER, '..', 'shared')).filter((f) => !f.endsWith('.test.ts'))];
  for (const f of pureFiles) {
    for (const spec of importsOf(f)) {
      if (/^(node:(fs|net|http|https|child_process|sqlite)|pg|express)$/.test(spec) || /(^|\/)store(\/|$)/.test(spec)) {
        offenders.push(`${path.relative(path.resolve(SERVER, '..'), f)} imports ${spec}`);
      }
    }
  }
  assert.deepEqual(offenders, []);
});

test('Boundary: every ProjectWriteStore method takes a Precondition as its first parameter', () => {
  const src = fs.readFileSync(path.join(SERVER, 'store', 'types.ts'), 'utf8');
  const body = /export interface ProjectWriteStore\s*{([\s\S]*?)\n}\n/.exec(src)?.[1];
  assert.ok(body, 'found ProjectWriteStore');
  const methods = [...body.matchAll(/^\s{2}(\w+)\(\s*([^,)\s]+)\s*:\s*([^,)\n]+)/gm)];
  const names = methods.map((m) => m[1]);
  assert.ok(names.length >= 9, `expected the write methods, found ${names.join(', ')}`);
  const bad = methods.filter((m) => m[3].trim() !== 'Precondition').map((m) => m[1]);
  assert.deepEqual(bad, [], 'write methods without a leading Precondition');
});

test('Boundary: read and session stores contain no content-writing methods', () => {
  const src = fs.readFileSync(path.join(SERVER, 'store', 'types.ts'), 'utf8');
  const read = /export interface ProjectReadStore\s*{([\s\S]*?)\n}\n/.exec(src)?.[1] ?? '';
  assert.doesNotMatch(read, /\b(create|update|delete|upsert|replace|restore|save)\w*\(/, 'ProjectReadStore is read-only');
});
