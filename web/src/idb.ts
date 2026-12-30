/** The browser's copy of what PostgreSQL does on the server: versioned, all-or-nothing commits. */
import { Engine } from '../../core/engine.ts';
import { nameFor } from '../../core/region.ts';
import { VersionConflict } from '../../core/host.ts';
import type { Storage } from '../../core/host.ts';
import type { Change } from '../../core/store.ts';
import type { Tenant, UsageEvent } from '../../core/types.ts';

const STORE = 'rows';
const key = (tenant: string, table: string, id: string): string => `${tenant}/${table}/${id}`;

const request = <R>(r: IDBRequest<R>): Promise<R> =>
  new Promise((ok, no) => {
    r.onsuccess = () => ok(r.result);
    r.onerror = () => no(r.error);
  });
const finished = (tx: IDBTransaction): Promise<void> =>
  new Promise((ok, no) => {
    tx.oncomplete = () => ok();
    tx.onabort = tx.onerror = () => no(tx.error ?? new Error('storage was interrupted'));
  });

export class BrowserStorage implements Storage {
  private readonly db: IDBDatabase;
  private constructor(db: IDBDatabase) {
    this.db = db;
  }
  static async open(): Promise<BrowserStorage> {
    const r = indexedDB.open(nameFor('meterly'), 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE);
    const db = await request(r);
    db.onversionchange = () => db.close();
    return new BrowserStorage(db);
  }
  async version(tenantId: string): Promise<number | null> {
    const row = await request<Change | undefined>(this.db.transaction(STORE).objectStore(STORE).get(key(tenantId, 'tenants', tenantId)));
    return row ? (row.row as Tenant).version : null;
  }
  async load(tenantId: string): Promise<Engine | null> {
    const range = IDBKeyRange.bound(`${tenantId}/`, `${tenantId}/\uffff`);
    const rows = await request<Change[]>(this.db.transaction(STORE).objectStore(STORE).getAll(range));
    if (!rows.length) return null;
    const seq = (c: Change): number => (c.table === 'usage_events' ? (c.row as UsageEvent).seq : 0);
    rows.sort((a, b) => seq(a) - seq(b));
    const e = new Engine(tenantId);
    e.load(rows);
    return e;
  }
  async create(e: Engine): Promise<void> {
    const tx = this.db.transaction(STORE, 'readwrite');
    const store = tx.objectStore(STORE);
    for (const t of e.tables()) for (const row of t.all()) store.put({ table: t.name, id: row.id, row }, key(e.tenantId, t.name, row.id));
    await finished(tx);
  }
  async save(tenantId: string, expected: number, changes: Change[]): Promise<void> {
    const tx = this.db.transaction(STORE, 'readwrite');
    const done = finished(tx);
    const store = tx.objectStore(STORE);
    const tenantKey = key(tenantId, 'tenants', tenantId);
    const stored = await request<Change | undefined>(store.get(tenantKey));
    if ((stored?.row as Tenant | undefined)?.version !== expected) {
      done.catch(() => undefined);
      tx.abort();
      throw new VersionConflict();
    }
    store.put({ ...stored!, row: { ...stored!.row, version: expected + 1 } }, tenantKey);
    for (const c of changes) {
      const row = c.table === 'tenants' ? { ...c.row, version: expected + 1 } : c.row;
      store.put({ ...c, row }, key(tenantId, c.table, c.id));
    }
    await done;
  }
  async clear(): Promise<void> {
    const tx = this.db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).clear();
    await finished(tx);
  }
}

/** Used when the browser refuses storage (some private windows): works, but forgets on reload. */
export class MemoryStorage implements Storage {
  private readonly engines = new Map<string, Engine>();
  version(id: string): Promise<number | null> {
    return Promise.resolve(this.engines.get(id)?.tenant.version ?? null);
  }
  load(id: string): Promise<Engine | null> {
    return Promise.resolve(this.engines.get(id) ?? null);
  }
  create(e: Engine): Promise<void> {
    this.engines.set(e.tenantId, e);
    return Promise.resolve();
  }
  save(): Promise<void> {
    return Promise.resolve();
  }
  clear(): Promise<void> {
    this.engines.clear();
    return Promise.resolve();
  }
}
