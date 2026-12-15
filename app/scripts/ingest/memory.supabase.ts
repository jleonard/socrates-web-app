/**
 * An in-memory stand-in for the slice of supabase-js the ingest uses
 * (select / update / upsert / delete with eq, neq, in, is, not, or, order,
 * range, single, count). Rows live in plain arrays, so a replay can run the
 * real ingest code without writing to production. Each request waits
 * `latencyMs`, so timings stay close to the real thing.
 */
type Row = Record<string, unknown>;
type Filter = (row: Row) => boolean;

const MAX_ROWS = 1000; // PostgREST's default cap on a response

function get(row: Row, col: string): unknown {
  const m = col.match(/^(\w+)->>(\w+)$/);
  if (!m) return row[col];
  const obj = row[m[1]] as Record<string, unknown> | null | undefined;
  const v = obj?.[m[2]];
  return v === undefined || v === null ? null : typeof v === "string" ? v : JSON.stringify(v);
}

function likeToRegex(pattern: string) {
  const esc = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/%/g, ".*");
  return new RegExp(`^${esc}$`, "s");
}

function parseList(list: string): string[] {
  return list.replace(/^\(|\)$/g, "").split(",").map((v) => v.replace(/^"|"$/g, ""));
}

type Result = { data: unknown; error: unknown; count?: number | null };

class Query implements PromiseLike<Result> {
  private filters: Filter[] = [];
  private orderCol: string | null = null;
  private ascending = true;
  private from_ = 0;
  private to_: number | null = null;
  private single_ = false;
  private head = false;
  private countMode = false;
  private cols: string[] | null = null;

  constructor(
    private db: MemorySupabase,
    private table: string,
    private op: "select" | "update" | "delete" | "upsert",
    private payload?: unknown,
    private onConflict?: string,
  ) {}

  setSelect(cols: string, opts?: { count?: string; head?: boolean }) {
    this.cols = cols.trim() === "*" ? null : cols.split(",").map((c) => c.trim());
    this.countMode = !!opts?.count;
    this.head = !!opts?.head;
    return this;
  }
  eq(col: string, v: unknown) { this.filters.push((r) => get(r, col) === v); return this; }
  neq(col: string, v: unknown) { this.filters.push((r) => get(r, col) !== null && get(r, col) !== v); return this; }
  in(col: string, vs: unknown[]) { const set = new Set(vs); this.filters.push((r) => set.has(get(r, col))); return this; }
  is(col: string, v: null) { this.filters.push((r) => get(r, col) === v); return this; }
  like(col: string, p: string) { const re = likeToRegex(p); this.filters.push((r) => re.test(String(get(r, col) ?? ""))); return this; }
  not(col: string, op: string, v: unknown) {
    if (op === "in") { const set = new Set(parseList(String(v))); this.filters.push((r) => get(r, col) !== null && !set.has(get(r, col) as string)); }
    else if (op === "is") this.filters.push((r) => get(r, col) !== v);
    else throw new Error(`memory supabase: not.${op} unsupported`);
    return this;
  }
  or(expr: string) {
    const parts = expr.split(",").map((p) => {
      const i = p.indexOf("."), j = p.indexOf(".", i + 1);
      const col = p.slice(0, i), op = p.slice(i + 1, j), val = p.slice(j + 1);
      if (op === "eq") return (r: Row) => get(r, col) === val;
      if (op === "like") { const re = likeToRegex(val); return (r: Row) => re.test(String(get(r, col) ?? "")); }
      throw new Error(`memory supabase: or ${op} unsupported`);
    });
    this.filters.push((r) => parts.some((f) => f(r)));
    return this;
  }
  order(col: string, opts?: { ascending?: boolean }) { this.orderCol = col; this.ascending = opts?.ascending ?? true; return this; }
  range(a: number, b: number) { this.from_ = a; this.to_ = b; return this; }
  single() { this.single_ = true; return this; }

  then<A = Result, B = never>(
    ok?: ((v: Result) => A | PromiseLike<A>) | null,
    bad?: ((e: unknown) => B | PromiseLike<B>) | null,
  ): PromiseLike<A | B> {
    return new Promise<Result>((resolve) => setTimeout(() => resolve(this.run()), this.db.latencyMs)).then(ok, bad);
  }

  private matches(): Row[] {
    return this.db.rows(this.table).filter((r) => this.filters.every((f) => f(r)));
  }

  private run(): { data: unknown; error: unknown; count?: number | null } {
    this.db.requests++;
    try {
      const rows = this.db.rows(this.table);
      if (this.op === "upsert") {
        const list = (Array.isArray(this.payload) ? this.payload : [this.payload]) as Row[];
        const keys = (this.onConflict ?? "id").split(",");
        for (const incoming of list) {
          const existing = rows.find((r) => keys.every((k) => r[k] === incoming[k]));
          if (existing) Object.assign(existing, incoming);
          else rows.push({ id: this.db.nextId(this.table), ...incoming });
        }
        return { data: null, error: null };
      }
      const hit = this.matches();
      if (this.op === "update") {
        for (const r of hit) Object.assign(r, structuredClone(this.payload as Row));
        return { data: null, error: null };
      }
      if (this.op === "delete") {
        const gone = new Set(hit);
        this.db.setRows(this.table, rows.filter((r) => !gone.has(r)));
        return { data: null, error: null };
      }
      if (this.countMode && this.head) return { data: null, error: null, count: hit.length };
      let out = [...hit];
      if (this.orderCol) {
        const c = this.orderCol, dir = this.ascending ? 1 : -1;
        out.sort((a, b) => ((a[c] as number) > (b[c] as number) ? dir : (a[c] as number) < (b[c] as number) ? -dir : 0));
      }
      const to = Math.min(this.to_ ?? Infinity, this.from_ + MAX_ROWS - 1);
      out = out.slice(this.from_, to + 1);
      const projected = out.map((r) => (this.cols ? Object.fromEntries(this.cols.map((c) => [c, structuredClone(r[c] ?? null)])) : structuredClone(r)));
      if (this.single_) {
        if (projected.length !== 1) return { data: null, error: { message: `single: ${projected.length} rows` } };
        return { data: projected[0], error: null };
      }
      return { data: projected, error: null, count: this.countMode ? hit.length : null };
    } catch (error) {
      return { data: null, error: { message: String(error) } };
    }
  }
}

export class MemorySupabase {
  requests = 0;
  private ids = new Map<string, number>();
  constructor(public tables: Record<string, Row[]>, public latencyMs = 0) {
    for (const [name, rows] of Object.entries(tables)) {
      this.ids.set(name, Math.max(0, ...rows.map((r) => Number(r.id) || 0)));
    }
  }
  rows(table: string): Row[] {
    return (this.tables[table] ??= []);
  }
  setRows(table: string, rows: Row[]) {
    this.tables[table] = rows;
  }
  nextId(table: string) {
    const id = (this.ids.get(table) ?? 0) + 1;
    this.ids.set(table, id);
    return id;
  }
  from(table: string) {
    return {
      select: (cols = "*", opts?: { count?: string; head?: boolean }) => new Query(this, table, "select").setSelect(cols, opts),
      update: (fields: Row) => new Query(this, table, "update", fields),
      delete: () => new Query(this, table, "delete"),
      upsert: (rows: Row | Row[], opts?: { onConflict?: string }) => new Query(this, table, "upsert", rows, opts?.onConflict),
    };
  }
}
