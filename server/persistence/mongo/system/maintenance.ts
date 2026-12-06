/**
 * Reviewed system infrastructure: test / dev-integration teardown. See README.md.
 */
import type { Connection } from 'mongoose';

const DROPPABLE = /^vyze_(test|devint)_[a-z0-9_]+$/;

export async function dropTestDatabase(conn: Connection): Promise<void> {
  const name = conn.db?.databaseName ?? '';
  if (!DROPPABLE.test(name)) throw new Error(`Refusing to drop database "${name}" (only vyze_test_* / vyze_devint_*).`);
  await conn.db!.dropDatabase();
}
