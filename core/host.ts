/**
 * Runs one tenant's commands one at a time and commits each to storage before
 * anyone sees it. The server gives it PostgreSQL; the browser demo, IndexedDB.
 */
import { handle } from './api.ts';
import type { ApiRequest, ApiResponse, Session } from './api.ts';
import type { Engine } from './engine.ts';
import { seed } from './seed.ts';
import type { Secrets, TenantId } from './seed.ts';
import type { Change } from './store.ts';

export class VersionConflict extends Error {}

export interface Storage {
  /** Version of the stored tenant, or null if it has never been stored. */
  version(tenantId: string): Promise<number | null>;
  load(tenantId: string): Promise<Engine | null>;
  create(e: Engine): Promise<void>;
  /** All changes or none. Throws VersionConflict if someone else has written since `expected`. */
  save(tenantId: string, expected: number, changes: Change[]): Promise<void>;
}
interface Unit {
  changes: Change[];
  commit(): void;
  rollback(): void;
}

export class TenantHost {
  private readonly storage: Storage;
  private readonly tenantId: TenantId;
  private readonly secrets: Secrets;
  private engine: Engine | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  onChange: (() => void) | null = null;
  onProgress: ((share: number) => void) | null = null;

  constructor(storage: Storage, tenantId: TenantId, secrets: Secrets) {
    this.storage = storage;
    this.tenantId = tenantId;
    this.secrets = secrets;
  }

  protected serial<R>(fn: () => Promise<R>): Promise<R> {
    const next = this.queue.then(fn, fn);
    this.queue = next.catch(() => undefined);
    return next;
  }
  /** The engine at the stored version, reloading if another process or tab has written. */
  protected async fresh(): Promise<Engine> {
    const version = await this.storage.version(this.tenantId);
    if (version === null) {
      const e = seed(this.tenantId, this.secrets, (share) => this.onProgress?.(share));
      await this.storage.create(e);
      this.engine = e;
    } else if (this.engine?.tenant.version !== version) {
      const e = await this.storage.load(this.tenantId);
      if (!e) throw new Error('the stored books are incomplete');
      this.engine = e;
    }
    return this.engine!;
  }
  private transact<R>(prepare: (e: Engine) => { value: R; unit?: Unit | undefined }): Promise<R> {
    return this.serial(async () => {
      for (let attempt = 0; ; attempt++) {
        const e = await this.fresh();
        const { value, unit } = prepare(e);
        if (!unit) return value;
        if (unit.changes.length === 0) {
          unit.commit();
          return value;
        }
        try {
          await this.storage.save(this.tenantId, e.tenant.version, unit.changes);
        } catch (err) {
          unit.rollback();
          if (err instanceof VersionConflict && attempt < 5) continue;
          throw err;
        }
        unit.commit();
        e.tenants.set(e.tenantId, { ...e.tenant, version: e.tenant.version + 1 });
        this.onChange?.();
        return value;
      }
    });
  }

  request(session: Session, req: ApiRequest): Promise<ApiResponse> {
    return this.transact((e) => {
      const value = handle(e, session, req);
      return { value, unit: value.unit };
    });
  }
  command<R>(fn: (e: Engine) => R): Promise<R> {
    return this.transact((e) => {
      const unit = e.prepare('system', () => fn(e));
      return { value: unit.result, unit };
    });
  }
}
