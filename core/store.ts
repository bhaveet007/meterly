/**
 * A small transactional store. Commands read and write rows here; every write is
 * journalled so a failed command leaves nothing behind, and a successful one
 * yields the exact set of rows a host must persist (PostgreSQL or IndexedDB).
 */
export interface Row {
  id: string;
}
export interface Change {
  table: string;
  id: string;
  row: Row;
}
interface JournalEntry {
  table: Table<Row>;
  id: string;
  before: Row | undefined;
}

export class Table<T extends Row> {
  readonly name: string;
  private readonly rows = new Map<string, T>();
  private readonly keyFns: Record<string, (row: T) => string>;
  private readonly indexes: Record<string, Map<string, Set<string>>> = {};
  private readonly journal: JournalEntry[];

  constructor(name: string, journal: JournalEntry[], keyFns: Record<string, (row: T) => string> = {}) {
    this.name = name;
    this.journal = journal;
    this.keyFns = keyFns;
    for (const k of Object.keys(keyFns)) this.indexes[k] = new Map();
  }

  get size(): number {
    return this.rows.size;
  }
  get(id: string): T | undefined {
    return this.rows.get(id);
  }
  must(id: string): T {
    const row = this.rows.get(id);
    if (!row) throw new Error(`${this.name} ${id} is missing`);
    return row;
  }
  all(): T[] {
    return [...this.rows.values()];
  }
  by(index: string, key: string): T[] {
    const ids = this.indexes[index]!.get(key);
    return ids ? Array.from(ids, (id) => this.rows.get(id)!) : [];
  }
  insert(row: T): T {
    if (this.rows.has(row.id)) throw new Error(`${this.name} ${row.id} already exists`);
    this.log(row.id);
    this.set(row.id, row);
    return row;
  }
  update(id: string, patch: Partial<Omit<T, 'id'>>): T {
    const next = { ...this.must(id), ...patch };
    this.log(id);
    this.set(id, next);
    return next;
  }
  /** Raw write used by loading and rollback; keeps indexes in step, skips the journal. */
  set(id: string, row: T | undefined): void {
    const old = this.rows.get(id);
    for (const [name, fn] of Object.entries(this.keyFns)) {
      const index = this.indexes[name]!;
      const from = old && fn(old);
      const to = row && fn(row);
      if (from === to) continue;
      if (from !== undefined) {
        const set = index.get(from);
        set?.delete(id);
        if (set?.size === 0) index.delete(from);
      }
      if (to !== undefined) {
        const set = index.get(to);
        if (set) set.add(id);
        else index.set(to, new Set([id]));
      }
    }
    if (row) this.rows.set(id, row);
    else this.rows.delete(id);
  }
  private log(id: string): void {
    this.journal.push({ table: this as unknown as Table<Row>, id, before: this.rows.get(id) });
  }
}

export class Journal {
  readonly entries: JournalEntry[] = [];

  changes(): Change[] {
    const seen = new Map<string, Change>();
    for (const e of this.entries) {
      const key = `${e.table.name}/${e.id}`;
      const row = e.table.get(e.id);
      if (row) seen.set(key, { table: e.table.name, id: e.id, row });
    }
    return [...seen.values()];
  }
  commit(): void {
    this.entries.length = 0;
  }
  rollback(): void {
    for (let i = this.entries.length - 1; i >= 0; i--) {
      const e = this.entries[i]!;
      e.table.set(e.id, e.before);
    }
    this.entries.length = 0;
  }
}
