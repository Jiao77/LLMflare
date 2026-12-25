import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

// Exercise production SQL and migrations in memory; adapt the small D1 API
// surface used by these tests without requiring a Cloudflare account.
export function testD1() {
  const db = new DatabaseSync(":memory:");
  const migrations = new URL("../migrations/", import.meta.url);
  const migrate = (file: string) => db.exec(readFileSync(new URL(file, migrations), "utf8"));
  const migrateAll = () => readdirSync(migrations).filter((name) => name.endsWith(".sql")).sort().forEach(migrate);

  function prepare(query: string) {
    const stmt = db.prepare(query);
    function bound(params: SQLInputValue[]) {
      const named = /\?[0-9]/.test(query) ? Object.fromEntries(params.map((value, index) => [String(index + 1), value])) : null;
      const run = () => named ? stmt.run(named) : stmt.run(...params);
      const all = () => ({ results: named ? stmt.all(named) : stmt.all(...params) });
      return {
        bind: (...next: SQLInputValue[]) => bound(next),
        async first() { return (named ? stmt.get(named) : stmt.get(...params)) ?? null; },
        async all() { return all(); },
        async run() { return run(); },
        batchSync: /^\s*select/i.test(query) ? all : run,
      };
    }
    return bound([]);
  }

  const binding = {
    prepare,
    withSession: () => ({ prepare }),
    async batch(statements: ReturnType<typeof prepare>[]) {
      db.exec("BEGIN");
      try {
        const results = statements.map((statement) => statement.batchSync());
        db.exec("COMMIT");
        return results;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  } as unknown as D1Database;
  return { db, binding, migrate, migrateAll };
}
