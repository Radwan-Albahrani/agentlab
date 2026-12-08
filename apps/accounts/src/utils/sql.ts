// SQL pieces runs.db's schemas share.
import { type SQL, sql } from 'drizzle-orm';

// A CHECK that column `name` holds one of `values` (a contract's enum).
export const oneOf = (name: string, values: readonly string[]): SQL =>
  sql.raw(`"${name}" in (${values.map((v) => `'${v.replaceAll("'", "''")}'`).join(', ')})`);
