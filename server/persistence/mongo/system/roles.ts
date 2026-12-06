/**
 * Reviewed system infrastructure: database users and roles (Phase 5). See README.md.
 *
 * Two users per environment, never shared:
 *  - migration user  (role `vyzeMigrator`): readWrite + dbAdmin on the one database. Runs
 *    `npm run db -- migrate | seed`. Never used by the running application.
 *  - application user (role `vyzeApp`): exactly the privileges the server needs.
 *      * immutable audit collections (auditEvents, approvals, agentFindings, scenarioRuns):
 *        find + insert only. No update, no remove: the database itself refuses to alter or
 *        delete audit history, independent of the Mongoose guard.
 *      * other collections: find + insert + update. No remove (soft supersede only); the single
 *        exception is `counters` (detached sequences are reset on scenario reload).
 *      * listIndexes everywhere (read-only index validation), find on schemaMigrations.
 *      * no createCollection / createIndex / dropIndex / dropCollection / dropDatabase / collMod.
 *    TTL deletion (sessions, quotas) is performed by the server's TTL monitor, not by this user.
 *
 * Self-managed / local replica sets: `provisionUsers` creates or updates both roles and users
 * (run by an administrator; passwords come from the environment and are never printed).
 * Atlas: database users and custom roles are managed in Atlas (UI, Admin API or Atlas CLI);
 * `atlasCustomRoleSpec` renders the same privileges for that purpose. See docs/db/README.md.
 */
import type { Connection, mongo } from 'mongoose';

import { COLLECTIONS, RAW_COLLECTIONS } from '../schemas.ts';

type Db = mongo.Db;

export const APP_ROLE = 'vyzeApp';
export const MIGRATOR_ROLE = 'vyzeMigrator';

export interface CollectionAccess {
  name: string;
  immutable?: boolean;
}

/** Every collection the schema declares, with its immutability flag. */
export function schemaCollectionAccess(): CollectionAccess[] {
  const specs = [...Object.values(COLLECTIONS), ...Object.values(RAW_COLLECTIONS)] as Array<{ name: string; immutable?: boolean }>;
  return specs.map((s) => ({ name: s.name, immutable: Boolean(s.immutable) }));
}

/** Collections whose documents the application may delete (and nothing else). */
const REMOVABLE = new Set(['counters']);

export interface Privilege {
  resource: { db: string; collection: string };
  actions: string[];
}

export function appRolePrivileges(dbName: string, collections: CollectionAccess[]): Privilege[] {
  const privileges: Privilege[] = collections.map((c) => {
    const actions = ['find', 'insert', 'listIndexes'];
    if (!c.immutable) actions.push('update');
    if (REMOVABLE.has(c.name)) actions.push('remove');
    return { resource: { db: dbName, collection: c.name }, actions: actions.sort() };
  });
  privileges.push({ resource: { db: dbName, collection: 'schemaMigrations' }, actions: ['find'] });
  privileges.push({ resource: { db: dbName, collection: '' }, actions: ['listCollections'] });
  return privileges;
}

export function migratorRoles(dbName: string) {
  return [
    { role: 'readWrite', db: dbName },
    { role: 'dbAdmin', db: dbName },
  ];
}

export interface ProvisionOptions {
  dbName: string;
  collections: CollectionAccess[];
  appUser: string;
  appPassword: string;
  migrationUser: string;
  migrationPassword: string;
}

/**
 * Creates or updates both roles and both users on a self-managed deployment. `adminConn` must be
 * opened by a user with userAdmin rights on the target database. Idempotent.
 */
export async function provisionUsers(adminConn: Connection, o: ProvisionOptions): Promise<{ created: string[]; updated: string[] }> {
  const target: Db = adminConn.useDb(o.dbName, { useCache: false }).db!;
  const created: string[] = [];
  const updated: string[] = [];
  const roles = (await target.command({ rolesInfo: 1 })) as { roles: Array<{ role: string }> };
  const hasRole = (r: string) => roles.roles.some((x) => x.role === r);
  const privileges = appRolePrivileges(o.dbName, o.collections);

  if (hasRole(APP_ROLE)) {
    await target.command({ updateRole: APP_ROLE, privileges, roles: [] });
    updated.push(`role ${APP_ROLE}`);
  } else {
    await target.command({ createRole: APP_ROLE, privileges, roles: [] });
    created.push(`role ${APP_ROLE}`);
  }
  const migrator = migratorRoles(o.dbName);
  if (hasRole(MIGRATOR_ROLE)) {
    await target.command({ updateRole: MIGRATOR_ROLE, privileges: [], roles: migrator });
    updated.push(`role ${MIGRATOR_ROLE}`);
  } else {
    await target.command({ createRole: MIGRATOR_ROLE, privileges: [], roles: migrator });
    created.push(`role ${MIGRATOR_ROLE}`);
  }

  const users = (await target.command({ usersInfo: 1 })) as { users: Array<{ user: string }> };
  const upsertUser = async (user: string, pwd: string, role: string) => {
    if (users.users.some((u) => u.user === user)) {
      await target.command({ updateUser: user, pwd, roles: [{ role, db: o.dbName }] });
      updated.push(`user ${user}`);
    } else {
      await target.command({ createUser: user, pwd, roles: [{ role, db: o.dbName }] });
      created.push(`user ${user}`);
    }
  };
  if (o.appUser === o.migrationUser) throw new Error('The application and migration users must be different.');
  await upsertUser(o.appUser, o.appPassword, APP_ROLE);
  await upsertUser(o.migrationUser, o.migrationPassword, MIGRATOR_ROLE);
  return { created, updated };
}

const ATLAS_ACTION: Record<string, string> = {
  find: 'FIND',
  insert: 'INSERT',
  update: 'UPDATE',
  remove: 'REMOVE',
  listIndexes: 'LIST_INDEXES',
  listCollections: 'LIST_COLLECTIONS',
};

/**
 * The application role as Atlas custom-role privileges, one `ACTION@db[.collection]` entry per
 * action (the form the Atlas CLI `customDbRoles create --privilege` flag takes). Verify against
 * the Atlas documentation for your CLI version before applying.
 */
export function atlasCustomRoleSpec(dbName: string, collections: CollectionAccess[]): string[] {
  const out: string[] = [];
  for (const p of appRolePrivileges(dbName, collections)) {
    const target = p.resource.collection ? `${p.resource.db}.${p.resource.collection}` : p.resource.db;
    for (const a of p.actions) out.push(`${ATLAS_ACTION[a] ?? a.toUpperCase()}@${target}`);
  }
  return out;
}
