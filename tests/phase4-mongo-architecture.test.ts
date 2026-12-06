/**
 * Phase 4 — raw MongoDB access prohibition (ADR 0001 rev. 2 §3b, enforcement layer 2).
 *
 * Fails on any access below the Mongoose tenant guard outside the reviewed
 * server/persistence/mongo/system/ directory: Model.collection, connection.db, getClient(),
 * connection.collection(), MongoClient, the raw `mongodb` driver import, Model.db.db,
 * Model.hydrate and Connection.bulkWrite. Request handlers may not enter a system context.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const ROOT = path.resolve(import.meta.dirname, '..');
const ALLOWED_DIR = path.join(ROOT, 'server', 'persistence', 'mongo', 'system') + path.sep;

const RULES: Array<[string, RegExp]> = [
  ['Model.collection / connection.collection()', /\.collection\s*[.(]/],
  [
    'connection.db / Model.db.db',
    /\.db\s*!|\.db\s*\??\.\s*(db|collection|collections|admin|command|dropDatabase|listCollections|createCollection|aggregate|watch|databaseName)/,
  ],
  ['getClient()', /\bgetClient\s*\(/],
  ['MongoClient', /\bMongoClient\b/],
  ['raw mongodb driver import', /from\s+['"]mongodb['"]|require\(\s*['"]mongodb['"]\s*\)/],
  ['Model.hydrate', /\.hydrate\s*\(/],
  ['Connection.bulkWrite', /\b(conn|connection)\s*\.\s*bulkWrite\s*\(/],
];

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) sourceFiles(full, out);
    else if (/\.(ts|tsx|mts|js|mjs)$/.test(entry.name)) out.push(full);
  }
  return out;
}

test('no raw MongoDB access outside server/persistence/mongo/system/', () => {
  const files = [
    ...sourceFiles(path.join(ROOT, 'server')),
    ...sourceFiles(path.join(ROOT, 'src')),
    ...sourceFiles(path.join(ROOT, 'scripts')),
    path.join(ROOT, 'server.ts'),
  ];
  assert.ok(files.length > 30, 'scanned the source tree');
  const violations: string[] = [];
  for (const file of files) {
    if (file.startsWith(ALLOWED_DIR)) continue;
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, i) => {
      const code = line.replace(/\/\/.*$/, '');
      if (/^\s*(\*|\/\*)/.test(code)) return; // comment lines
      for (const [name, re] of RULES) {
        if (re.test(code)) violations.push(`${path.relative(ROOT, file)}:${i + 1} ${name}: ${line.trim()}`);
      }
    });
  }
  assert.deepEqual(violations, []);
});

test('the reviewed system directory is the only raw-access location and is documented', () => {
  const readme = fs.readFileSync(path.join(ALLOWED_DIR, 'README.md'), 'utf8');
  for (const f of fs.readdirSync(ALLOWED_DIR).filter((n) => n.endsWith('.ts'))) {
    assert.ok(readme.includes(f), `system/${f} is listed in system/README.md`);
  }
});

test('request handlers never enter a system context or touch models directly', () => {
  for (const rel of ['server/app.ts', 'server.ts']) {
    const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.ok(!/withSystemContext\s*\(/.test(text), `${rel} must not call withSystemContext`);
    assert.ok(!/\.models\.(envelope|raw)\b/.test(text), `${rel} must not use Mongoose models`);
  }
});
