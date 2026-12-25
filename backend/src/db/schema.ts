/** Product schema SQL, shared by runtime initialization and isolated test databases. */
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";

export const SCHEMA_SQL = fs.readFileSync(path.join(__dirname, "baseline.sql"), "utf8");

interface SchemaColumn {
  cid: number;
  name: string;
  type: string;
  notnull: number;
  dflt_value: string | null;
  pk: number;
}

function tableNames(db: Database.Database): string[] {
  return (db.prepare(
    "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
  ).all() as Array<{ name: string }>).map((row) => row.name);
}

function identifier(name: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(name)) {
    throw new Error("Product database schema contains an unsupported object name");
  }
  return name;
}

/** Column types, nullability, keys, and indexes of one database. */
export function productSchemaShape(db: Database.Database): string {
  const objects = db.prepare(
    "SELECT type,name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name",
  ).all();
  const tables = tableNames(db).map((table) => {
    const safe = identifier(table);
    const columns = db.prepare(`PRAGMA table_info(${safe})`).all() as SchemaColumn[];
    const indexes = (db.prepare(`PRAGMA index_list(${safe})`).all() as Array<{
      name: string; unique: number; origin: string; partial: number;
    }>).map((index) => ({
      name: index.name,
      unique: index.unique,
      origin: index.origin,
      partial: index.partial,
      columns: db.prepare(`PRAGMA index_info(${identifier(index.name)})`).all(),
    })).sort((left, right) => left.name.localeCompare(right.name));
    return { table, columns, indexes };
  });
  return JSON.stringify({ objects, tables });
}

const reference = new Database(":memory:");
reference.exec(SCHEMA_SQL);
export const CURRENT_SCHEMA_VERSION = Number(reference.pragma("user_version", { simple: true }));
if (CURRENT_SCHEMA_VERSION < 1) throw new Error("Missing product baseline version");
const CURRENT_PRODUCT_SCHEMA = productSchemaShape(reference);
reference.close();

/** Reject any database whose objects differ from the current baseline. */
export function assertCurrentProductSchema(db: Database.Database): void {
  if (productSchemaShape(db) !== CURRENT_PRODUCT_SCHEMA) {
    throw new Error("Product database schema does not match the current baseline");
  }
}
