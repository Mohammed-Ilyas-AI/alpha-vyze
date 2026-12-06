/**
 * Phase 5 — the ESLint persistence-boundary rules fire (and stay silent in the reviewed system
 * directory and on legitimate Database-seam access).
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import { ESLint } from 'eslint';

const eslint = new ESLint({ cwd: path.resolve(import.meta.dirname, '..') });
const lint = async (code: string, file: string) => {
  const [r] = await eslint.lintText(code, { filePath: path.resolve(import.meta.dirname, '..', file) });
  return r.messages.map((m) => m.ruleId ?? m.message);
};

const VIOLATIONS: Array<[string, string]> = [
  ['driver import', "import { MongoClient } from 'mongodb';"],
  ['Model.collection', 'export const f = (m: any) => m.collection.updateOne({}, {});'],
  ['connection.collection()', "export const f = (conn: any) => conn.collection('auditEvents');"],
  ['connection.db!', "export const f = (conn: any) => conn.db!.dropDatabase();"],
  ['connection.db.admin', 'export const f = (conn: any) => conn.db.admin();'],
  ['getClient()', 'export const f = (conn: any) => conn.getClient();'],
  ['MongoClient', 'export const x = (globalThis as any).MongoClient;'],
  ['Model.hydrate', 'export const f = (m: any) => m.hydrate({});'],
  ['Connection.bulkWrite', 'export const f = (conn: any) => conn.bulkWrite([]);'],
];

test('raw driver access outside the reviewed directory is an ESLint error', async () => {
  for (const [name, code] of VIOLATIONS) {
    const rules = await lint(code, 'server/services/probe.ts');
    assert.ok(
      rules.some((r) => r === 'no-restricted-syntax' || r === 'no-restricted-imports'),
      `${name} must be reported (got ${JSON.stringify(rules)})`
    );
  }
});

test('the same code is allowed inside server/persistence/mongo/system/', async () => {
  for (const [name, code] of VIOLATIONS) {
    assert.deepEqual(await lint(code, 'server/persistence/mongo/system/probe.ts'), [], name);
  }
});

test('the frontend may not import database libraries or server persistence', async () => {
  assert.ok((await lint("import mongoose from 'mongoose';", 'src/probe.ts')).includes('no-restricted-imports'));
  assert.ok((await lint("import { x } from '../server/persistence/database.ts';", 'src/probe.ts')).includes('no-restricted-imports'));
});

test('legitimate Database-seam access is not flagged', async () => {
  const ok = 'export const f = (s: any, db: any) => [s.db.activeScenarioId(), db.models.raw.users, db.repos.cases, s.db.readiness()];';
  assert.deepEqual(await lint(ok, 'server/services/probe.ts'), []);
});
