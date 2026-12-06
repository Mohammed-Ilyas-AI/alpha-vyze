/**
 * Reviewed system infrastructure: platform counters. See README.md.
 *
 * - `nextInTransaction` (audit ids): incremented inside the caller's transaction, so it rolls
 *   back with it, exactly like the memory adapter's journaled counter.
 * - `nextDetached` (ACT / DOC sequences): incremented outside any transaction; never rolled back
 *   (gaps allowed, as with any database sequence).
 */
import type { ClientSession } from 'mongoose';

import type { EnvelopeModel } from '../schemas.ts';

export async function nextInTransaction(counters: EnvelopeModel, key: string, session: ClientSession): Promise<number> {
  const doc = await counters.collection.findOneAndUpdate(
    { key },
    { $inc: { value: 1 } },
    { upsert: true, returnDocument: 'after', session }
  );
  return Number(doc?.value ?? 1);
}

export async function nextDetached(counters: EnvelopeModel, key: string): Promise<number> {
  const doc = await counters.collection.findOneAndUpdate({ key }, { $inc: { value: 1 } }, { upsert: true, returnDocument: 'after' });
  return Number(doc?.value ?? 1);
}

export async function resetDetached(counters: EnvelopeModel, keys: string[]): Promise<void> {
  if (keys.length) await counters.collection.deleteMany({ key: { $in: keys } });
}
