import postgres from "postgres";

export type SqlClient = postgres.Sql;

let cachedSql: SqlClient | null = null;

/**
 * Returns a pooled PostgreSQL client connected via SUPABASE_DB_URL.
 * Uses prepare: false for full compatibility with Supavisor transaction pooling.
 * Bigint columns are converted to JS numbers when safe (matching SQLite numeric IDs & kobo).
 */
export function getSql(): SqlClient {
  if (cachedSql) return cachedSql;
  const deno = (globalThis as { Deno?: { env: { get(k: string): string | undefined } } }).Deno;
  const dbUrl = (deno?.env.get("SUPABASE_DB_URL") || "").trim();
  if (!dbUrl) {
    throw new Error("SUPABASE_DB_URL is not configured in the Edge Function runtime.");
  }
  cachedSql = postgres(dbUrl, {
    prepare: false,
    max: 5,
    idle_timeout: 20,
    connect_timeout: 10,
    types: {
      bigint: {
        to: 20,
        from: [20],
        serialize: (x: number | bigint | string) => String(x),
        parse: (x: string) => {
          const n = Number(x);
          return Number.isSafeInteger(n) ? n : x;
        },
      },
    },
  });
  return cachedSql;
}

export async function withTransaction<T>(
  sql: SqlClient,
  fn: (tx: postgres.TransactionSql) => Promise<T>,
): Promise<T> {
  return (await sql.begin(async (tx) => await fn(tx))) as T;
}

