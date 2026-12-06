/**
 * ALPHA VYZE database operations (Phase 5). Run with the MIGRATION user, never the app user.
 *
 *   npm run db -- status                       migrations applied / pending, index drift (read-only)
 *   npm run db -- migrate                      apply pending versioned migrations, then validate indexes
 *   npm run db -- validate                     read-only index + migration validation (exit 1 on drift)
 *   npm run db -- seed organization --id org_x --name "..."
 *   npm run db -- seed institution  --tenant tenant-x --name "..." --org org_x [--short "..."]
 *   npm run db -- seed user         --id usr_x --firebase-uid <uid> --email a@b --name "..."
 *   npm run db -- seed membership   --id mem_x --user usr_x --tenant tenant-x --org org_x --roles ANALYST,APPROVER
 *   npm run db -- seed workspace                first-run initialisation only (never reloads)
 *   npm run db -- seed demo                     dev only: synthetic demo orgs, personas, grant
 *   npm run db -- provision-users              self-managed / local replica set only (admin URI)
 *   npm run db -- atlas-role                   print the app role as Atlas custom-role privileges
 *
 * Environment (.env.local, never committed):
 *   MONGODB_MIGRATION_URI   migration user URI (falls back to MONGODB_URI for local development)
 *   MONGODB_DB              database name (default alpha_vyze_dev)
 *   provision-users only: MONGODB_ADMIN_URI, VYZE_APP_DB_USER, VYZE_APP_DB_PASSWORD,
 *                         VYZE_MIGRATION_DB_USER, VYZE_MIGRATION_DB_PASSWORD
 * URIs and passwords are never printed.
 */
import fs from 'node:fs';
import path from 'node:path';

import dotenv from 'dotenv';
import mongoose from 'mongoose';

import { redactUri } from '../server/persistence/mongo/connection.ts';
import {
  seedDemo,
  seedInstitution,
  seedMembership,
  seedOrganization,
  seedUser,
  seedWorkspace,
  type SeedResult,
} from '../server/persistence/mongo/provisioning.ts';
import { createMongoDatabase } from '../server/persistence/mongo/repositories.ts';
import { migrationStatus, runMigrations } from '../server/persistence/mongo/system/migrations.ts';
import { atlasCustomRoleSpec, provisionUsers, schemaCollectionAccess } from '../server/persistence/mongo/system/roles.ts';

if (fs.existsSync(path.resolve(process.cwd(), '.env.local'))) dotenv.config({ path: path.resolve(process.cwd(), '.env.local'), quiet: true });
dotenv.config({ quiet: true });

const [command, ...rest] = process.argv.slice(2);
const flags: Record<string, string> = {};
const positional: string[] = [];
for (let i = 0; i < rest.length; i++) {
  if (rest[i].startsWith('--')) flags[rest[i].slice(2)] = rest[i + 1]?.startsWith('--') || rest[i + 1] === undefined ? 'true' : rest[++i];
  else positional.push(rest[i]);
}
const need = (k: string) => {
  const v = flags[k];
  if (!v || v === 'true') throw new Error(`Missing --${k}.`);
  return v;
};
const dbName = process.env.MONGODB_DB || 'alpha_vyze_dev';


const print = (r: SeedResult) => console.log(`${r.action.padEnd(9)} ${r.id}${r.warning ? `  (warning: ${r.warning})` : ''}`);

async function withDb<T>(fn: (db: Awaited<ReturnType<typeof createMongoDatabase>>) => Promise<T>): Promise<T> {
  const uri = process.env.MONGODB_MIGRATION_URI || process.env.MONGODB_URI;
  if (!uri) throw new Error('Set MONGODB_MIGRATION_URI (migration user) in .env.local.');
  console.log(`[db] ${redactUri(uri)} db=${dbName}`);
  // No DDL at open: only `migrate` changes collections and indexes.
  const db = await createMongoDatabase({ uri, dbName, ensureIndexes: false, appName: 'alpha-vyze-migrator' });
  try {
    return await fn(db);
  } finally {
    await db.close();
  }
}

async function main() {
  switch (command) {
    case 'status':
    case 'validate': {
      const ok = await withDb(async (db) => {
        const s = await migrationStatus(db.conn);
        const check = await db.schemaCheck();
        console.log(`applied:  ${s.applied.map((a) => a.id).join(', ') || '(none)'}`);
        console.log(`pending:  ${s.pending.join(', ') || '(none)'}`);
        if (s.checksumMismatch.length) console.log(`CHECKSUM MISMATCH: ${s.checksumMismatch.join(', ')}`);
        console.log(`indexes:  ${check.indexDrift.length ? check.indexDrift.join('; ') : 'in sync with the schema'}`);
        return check.current;
      });
      if (command === 'validate' && !ok) process.exitCode = 1;
      return;
    }
    case 'migrate': {
      await withDb(async (db) => {
        const r = await runMigrations(db.conn, db.models.all, { log: (l) => console.log(`  ${l}`), by: 'scripts/db.ts' });
        console.log(`applied: ${r.applied.join(', ') || '(none)'}; already applied: ${r.skipped.length}`);
        if (r.drift.length) {
          console.log(`INDEX DRIFT after migrate: ${JSON.stringify(r.drift)}`);
          process.exitCode = 1;
        } else console.log('indexes: in sync with the schema');
      });
      return;
    }
    case 'seed': {
      const kind = positional[0];
      await withDb(async (db) => {
        const check = await db.schemaCheck();
        if (!check.current) throw new Error(`Run migrate first (pending: ${check.pending.join(', ') || 'none'}; drift: ${check.indexDrift.join('; ') || 'none'}).`);
        switch (kind) {
          case 'organization':
            return print(await seedOrganization(db, { organizationId: need('id'), name: need('name') }));
          case 'institution':
            return print(
              await seedInstitution(db, { tenantId: need('tenant'), legalName: need('name'), shortName: flags.short, organizationId: need('org') })
            );
          case 'user':
            return print(
              await seedUser(db, { userId: need('id'), firebaseUid: need('firebase-uid'), email: need('email'), displayName: need('name') })
            );
          case 'membership':
            return print(
              await seedMembership(db, {
                membershipId: need('id'),
                userId: need('user'),
                tenantId: need('tenant'),
                organizationId: need('org'),
                roles: need('roles').split(','),
              })
            );
          case 'workspace':
            return print(await seedWorkspace(db));
          case 'demo':
            if (!/(_dev|_devint_|_test_|_local)/.test(dbName)) {
              throw new Error(`Refusing demo seed on database "${dbName}" (dev, local or test databases only).`);
            }
            for (const r of await seedDemo(db)) print(r);
            return;
          default:
            throw new Error('seed what? organization | institution | user | membership | workspace | demo');
        }
      });
      return;
    }
    case 'provision-users': {
      const adminUri = process.env.MONGODB_ADMIN_URI;
      const env = (k: string) => {
        const v = process.env[k];
        if (!v) throw new Error(`Set ${k} in .env.local.`);
        return v;
      };
      if (!adminUri) throw new Error('Set MONGODB_ADMIN_URI (a user with userAdmin on the target database). Atlas: use `atlas-role` and the Atlas UI/CLI instead.');
      const conn = await mongoose.createConnection(adminUri, { dbName, autoIndex: false, autoCreate: false }).asPromise();
      try {
        const r = await provisionUsers(conn, {
          dbName,
          collections: schemaCollectionAccess(),
          appUser: env('VYZE_APP_DB_USER'),
          appPassword: env('VYZE_APP_DB_PASSWORD'),
          migrationUser: env('VYZE_MIGRATION_DB_USER'),
          migrationPassword: env('VYZE_MIGRATION_DB_PASSWORD'),
        });
        console.log(`created: ${r.created.join(', ') || '(none)'}; updated: ${r.updated.join(', ') || '(none)'}`);
      } finally {
        await conn.close();
      }
      return;
    }
    case 'atlas-role': {
      console.log(`# Atlas custom role "vyzeApp" for database ${dbName} (one privilege per line):`);
      for (const p of atlasCustomRoleSpec(dbName, schemaCollectionAccess())) console.log(p);
      console.log('# Migration user: built-in roles readWrite@<db> and dbAdmin@<db>.');
      return;
    }
    default:
      console.log('usage: npm run db -- status | migrate | validate | seed <kind> [...] | provision-users | atlas-role');
      process.exitCode = command ? 1 : 0;
  }
}

main().then(
  () => process.exit(process.exitCode ?? 0),
  (err) => {
    console.error(`[db] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
);
