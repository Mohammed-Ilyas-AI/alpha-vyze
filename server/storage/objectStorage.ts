/**
 * Object storage abstraction for document bytes (seam question 3).
 *
 * Phase 3 ships two adapters:
 * - LocalFsObjectStorage: development runtime, under `.data/objects` (git-ignored).
 * - MemoryObjectStorage: tests.
 * Phase 4+ can add GCS or S3 behind the same interface; that choice is still open.
 *
 * Keys are always built by `tenantObjectKey()`: `tenants/<tenantId>/<kind>/<id>`. Every segment is
 * validated, and the filesystem adapter re-checks that the resolved path stays inside its root,
 * so a crafted id cannot escape a tenant prefix or the storage directory.
 */
import fs from 'node:fs/promises';
import path from 'node:path';

import type { TenantId } from '../../src/domain/types.ts';

export interface ObjectStorage {
  put(key: string, bytes: Buffer): Promise<void>;
  get(key: string): Promise<Buffer | null>;
  delete(key: string): Promise<void>;
  /** Deletes every object under a tenant-built prefix. */
  deletePrefix(prefix: string): Promise<void>;
}

const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export class InvalidObjectKeyError extends Error {
  readonly code = 'INVALID_OBJECT_KEY';
  readonly statusCode = 400;
  constructor(key: string) {
    super(`Invalid object storage key: ${JSON.stringify(key)}`);
  }
}

function assertSegment(segment: string, key: string): void {
  if (!SEGMENT.test(segment) || segment === '.' || segment === '..' || segment.includes('..')) {
    throw new InvalidObjectKeyError(key);
  }
}

export function assertValidKey(key: string): void {
  const parts = key.split('/');
  if (parts.length < 2) throw new InvalidObjectKeyError(key);
  for (const p of parts) assertSegment(p, key);
}

export function tenantObjectKey(tenantId: TenantId, kind: string, id: string): string {
  const key = `tenants/${tenantId}/${kind}/${id}`;
  assertValidKey(key);
  return key;
}

export function tenantObjectPrefix(tenantId: TenantId, kind: string): string {
  const prefix = `tenants/${tenantId}/${kind}`;
  assertValidKey(prefix);
  return prefix;
}

export class MemoryObjectStorage implements ObjectStorage {
  private objects = new Map<string, Buffer>();
  async put(key: string, bytes: Buffer): Promise<void> {
    assertValidKey(key);
    this.objects.set(key, Buffer.from(bytes));
  }
  async get(key: string): Promise<Buffer | null> {
    assertValidKey(key);
    const b = this.objects.get(key);
    return b ? Buffer.from(b) : null;
  }
  async delete(key: string): Promise<void> {
    assertValidKey(key);
    this.objects.delete(key);
  }
  async deletePrefix(prefix: string): Promise<void> {
    assertValidKey(prefix);
    for (const k of [...this.objects.keys()]) {
      if (k.startsWith(`${prefix}/`)) this.objects.delete(k);
    }
  }
}

export class LocalFsObjectStorage implements ObjectStorage {
  private readonly root: string;
  constructor(rootDir: string) {
    this.root = path.resolve(rootDir);
  }
  private resolve(key: string): string {
    assertValidKey(key);
    const full = path.resolve(this.root, ...key.split('/'));
    if (!full.startsWith(this.root + path.sep)) throw new InvalidObjectKeyError(key);
    return full;
  }
  async put(key: string, bytes: Buffer): Promise<void> {
    const full = this.resolve(key);
    await fs.mkdir(path.dirname(full), { recursive: true });
    const tmp = `${full}.${process.pid}.tmp`;
    await fs.writeFile(tmp, bytes);
    await fs.rename(tmp, full);
  }
  async get(key: string): Promise<Buffer | null> {
    try {
      return await fs.readFile(this.resolve(key));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  }
  async delete(key: string): Promise<void> {
    await fs.rm(this.resolve(key), { force: true });
  }
  async deletePrefix(prefix: string): Promise<void> {
    await fs.rm(this.resolve(prefix), { recursive: true, force: true });
  }
}
