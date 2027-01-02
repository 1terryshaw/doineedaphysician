// In-memory stand-in for the few supabase-js calls the weekly digest makes. Offline tests only.
import type { SupabaseClient } from "@supabase/supabase-js";

type Row = Record<string, any>;
type Result = { data: any; error: { code?: string; message: string } | null };

export class FakeDb {
  tables: Record<string, Row[]>;
  /** Return an error to make a call fail. */
  fail: (table: string, op: string, payload?: Row) => { code?: string; message: string } | null = () => null;
  calls: { table: string; op: string }[] = [];
  private nextId = 1;
  constructor(tables: Record<string, Row[]>) { this.tables = tables; }
  get client(): SupabaseClient { return this as unknown as SupabaseClient; }
  from(table: string) { return new Query(this, table); }
  newId() { return `guard-${this.nextId++}`; }
}

class Query implements PromiseLike<Result> {
  private op = "select";
  private payload: Row = {};
  private conflict: string[] = [];
  private filters: ((r: Row) => boolean)[] = [];
  private orders: { col: string; asc: boolean }[] = [];
  private window: [number, number] = [0, Infinity];
  private single = false;
  constructor(private db: FakeDb, private table: string) {}
  select(_cols?: string) { return this; }
  upsert(row: Row, o: { onConflict: string; ignoreDuplicates: boolean }) {
    if (!o.ignoreDuplicates) throw new Error("the guard must never overwrite a reservation");
    this.op = "insert"; this.payload = row; this.conflict = o.onConflict.split(","); return this;
  }
  update(patch: Row) { this.op = "update"; this.payload = patch; return this; }
  eq(c: string, v: unknown) { this.filters.push((r) => r[c] === v); return this; }
  not(c: string, op: string, v: unknown) {
    if (op !== "is" || v !== null) throw new Error("unsupported not()");
    this.filters.push((r) => r[c] != null); return this;
  }
  gte(c: string, v: string) { this.filters.push((r) => Date.parse(r[c]) >= Date.parse(v)); return this; }
  lt(c: string, v: string) { this.filters.push((r) => Date.parse(r[c]) < Date.parse(v)); return this; }
  order(col: string, o?: { ascending?: boolean }) { this.orders.push({ col, asc: o?.ascending !== false }); return this; }
  range(a: number, b: number) { this.window = [a, b]; return this; }
  limit(n: number) { this.window = [0, n - 1]; return this; }
  maybeSingle() { this.single = true; return this; }
  then<A, B>(ok?: ((v: Result) => A | PromiseLike<A>) | null, bad?: ((e: unknown) => B | PromiseLike<B>) | null) {
    return Promise.resolve().then(() => this.run()).then(ok, bad);
  }
  private run(): Result {
    this.db.calls.push({ table: this.table, op: this.op });
    const forced = this.db.fail(this.table, this.op, this.payload);
    if (forced) return { data: null, error: forced };
    const rows = this.db.tables[this.table];
    if (!rows) return { data: null, error: { code: "PGRST205", message: `Could not find the table '${this.table}'` } };
    if (this.op === "insert") {
      if (rows.some((r) => this.conflict.every((c) => r[c] === this.payload[c]))) return { data: [], error: null };
      const row = { id: this.db.newId(), resend_id: null, last_error: null, ...this.payload };
      rows.push(row);
      return { data: [{ ...row }], error: null };
    }
    let hit = rows.filter((r) => this.filters.every((f) => f(r)));
    if (this.op === "update") { hit.forEach((r) => Object.assign(r, this.payload)); return { data: hit.map((r) => ({ ...r })), error: null }; }
    hit = [...hit].sort((a, b) => {
      for (const o of this.orders) if (a[o.col] !== b[o.col]) return (a[o.col] < b[o.col] ? -1 : 1) * (o.asc ? 1 : -1);
      return 0;
    }).slice(this.window[0], this.window[1] + 1);
    return { data: this.single ? hit[0] ?? null : hit.map((r) => ({ ...r })), error: null };
  }
}
