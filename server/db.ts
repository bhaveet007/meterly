/** PostgreSQL storage. Runs on PGlite (PostgreSQL compiled to WebAssembly), in memory or in a folder. */
import { PGlite, types } from '@electric-sql/pglite';
import type { Transaction } from '@electric-sql/pglite';
import { readFile, readdir } from 'node:fs/promises';
import { Engine } from '../core/engine.ts';
import type { Change, Row } from '../core/store.ts';
import { VersionConflict } from '../core/host.ts';
import type { Storage } from '../core/host.ts';
import { SCHEMA, snake } from './schema.ts';
import type { Kind, TableName } from './schema.ts';

const parsers = {
  [types.INT8]: (v: string): bigint => BigInt(v),
  [types.TIMESTAMPTZ]: (v: string): number => Date.parse(v),
  [types.NUMERIC]: (v: string): string => v,
};

const toColumn = (v: unknown, kind: Kind): unknown =>
  v === null ? null : kind === 'money' ? (v as bigint).toString() : kind === 'time' ? new Date(v as number).toISOString() : v;
const fromColumn = (v: unknown, kind: Kind): unknown => (kind === 'int' && typeof v === 'bigint' ? Number(v) : v);

export class Database implements Storage {
  readonly pg: PGlite;
  private constructor(pg: PGlite) {
    this.pg = pg;
  }

  static async open(dataDir?: string): Promise<Database> {
    const pg = await PGlite.create(dataDir ?? 'memory://', { parsers });
    const db = new Database(pg);
    await db.migrate();
    return db;
  }
  close(): Promise<void> {
    return this.pg.close();
  }

  private async migrate(): Promise<void> {
    await this.pg.exec('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
    const dir = new URL('./migrations/', import.meta.url);
    const done = new Set((await this.pg.query<{ name: string }>('SELECT name FROM schema_migrations')).rows.map((r) => r.name));
    for (const name of (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()) {
      if (done.has(name)) continue;
      const sql = await readFile(new URL(name, dir), 'utf8');
      await this.pg.transaction(async (tx) => {
        await tx.exec(sql);
        await tx.query('INSERT INTO schema_migrations (name) VALUES ($1)', [name]);
      });
    }
  }

  /** A transaction that can see one tenant only, enforced by row-level security. */
  asTenant<R>(tenantId: string, fn: (tx: Transaction) => Promise<R>): Promise<R> {
    return this.pg.transaction(async (tx) => {
      await tx.exec('SET LOCAL ROLE meterly_app');
      await tx.query("SELECT set_config('meterly.tenant', $1, true)", [tenantId]);
      return fn(tx);
    });
  }

  version(tenantId: string): Promise<number | null> {
    return this.asTenant(tenantId, async (tx) => {
      const r = await tx.query<{ version: bigint }>('SELECT version FROM tenants');
      return r.rows[0] ? Number(r.rows[0].version) : null;
    });
  }

  async load(tenantId: string): Promise<Engine | null> {
    const e = new Engine(tenantId);
    const found = await this.asTenant(tenantId, async (tx) => {
      for (const [table, { columns }] of Object.entries(SCHEMA)) {
        // Insertion order matters to the core, and seq or id gives it back.
        const order = table === 'usage_events' ? 'seq' : 'id COLLATE "C"';
        const { rows } = await tx.query<Record<string, unknown>>(`SELECT * FROM ${table} ORDER BY ${order}`);
        e.load(rows.map((r): Change => {
          const row: Record<string, unknown> = {};
          for (const [prop, kind] of Object.entries(columns)) row[prop] = fromColumn(r[snake(prop)], kind);
          return { table, id: row['id'] as string, row: row as unknown as Row };
        }));
      }
      return e.tenants.size > 0;
    });
    return found ? e : null;
  }

  /**
   * Write one command's rows in one transaction. The version check makes two
   * servers sharing a database safe: the second to commit is told to reload.
   */
  async save(tenantId: string, expected: number | null, changes: Change[]): Promise<void> {
    await this.asTenant(tenantId, async (tx) => {
      if (expected !== null) {
        const r = await tx.query('UPDATE tenants SET version = version + 1 WHERE version = $1 RETURNING id', [expected]);
        if (r.rows.length === 0) throw new VersionConflict();
      }
      const byTable = new Map<TableName, Row[]>();
      for (const c of changes) {
        const list = byTable.get(c.table as TableName);
        if (list) list.push(c.row);
        else byTable.set(c.table as TableName, [c.row]);
      }
      for (const [table, rows] of byTable) {
        const { columns, appendOnly } = SCHEMA[table];
        const props = Object.entries(columns) as [string, Kind][];
        const names = props.map(([p]) => `"${snake(p)}"`);
        const update = names.filter((n) => n !== '"id"').map((n) => `${n} = excluded.${n}`).join(', ');
        const data = rows.map((row) => {
          const out: Record<string, unknown> = { tenant_id: tenantId };
          for (const [p, k] of props) out[snake(p)] = toColumn((row as unknown as Record<string, unknown>)[p], k);
          if (table === 'tenants' && expected !== null) out['version'] = expected + 1;
          return out;
        });
        for (let i = 0; i < data.length; i += 2000)
          await tx.query(
            `INSERT INTO ${table} (tenant_id, ${names.join(', ')})
             SELECT tenant_id, ${names.join(', ')} FROM jsonb_populate_recordset(NULL::${table}, $1::jsonb)
             ${appendOnly ? '' : `ON CONFLICT (tenant_id, id) DO UPDATE SET ${update}`}`,
            [JSON.stringify(data.slice(i, i + 2000))],
          );
      }
    });
  }

  /** Store a freshly built tenant. */
  async create(e: Engine): Promise<void> {
    const rows = e.tables().flatMap((t) => t.all().map((row): Change => ({ table: t.name, id: row.id, row })));
    await this.save(e.tenantId, null, rows);
  }
}
