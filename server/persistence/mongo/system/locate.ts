/**
 * Reviewed system infrastructure: tenant ownership lookup. See README.md.
 *
 * Returns ONLY the owning tenant id of a live record (never the record), so services can answer
 * 403 for another tenant's id instead of 404. The caller must already hold an execution context.
 */
import type { ClientSession } from 'mongoose';

import type { TenantId } from '../../../../src/domain/types.ts';
import { currentContext } from '../../../context/requestContext.ts';
import type { EnvelopeModel } from '../schemas.ts';

export async function locateTenant(model: EnvelopeModel, key: string, session?: ClientSession): Promise<TenantId | null> {
  currentContext(`${model.collection.collectionName}.locate`);
  const hit = await model.collection.findOne({ key, _live: true }, { projection: { _id: 0, tenantId: 1 }, session });
  return (hit?.tenantId as TenantId | undefined) ?? null;
}
