import { createRequire } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import type { VellumDriverConfig } from "@dandi007/vellum";

// Immutable historical definitions. Never consult today's template registry during upgrades.
const work = { template: "work", fixed_files: false, file_rules: {
  "index.md": "protected", "golden-order.md": "append_only", "history.md": "append_only",
} };
const memory = { template: "memory", fixed_files: true, file_rules: { "index.md": "protected" } };
const empty = { template: "empty", fixed_files: false, file_rules: {} };

export function importedPolicy(namespace: string) {
  return namespace === "memory" ? memory : work;
}

type Row = { tenant: string; namespace: string; id: string; value: string };

function plan(rows: Row[]) {
  return rows.flatMap(({ tenant, namespace, id, value }) => {
    const meta = JSON.parse(value);
    if (!meta || typeof meta !== "object" || Array.isArray(meta)) throw new Error("Invalid entry metadata");
    if ("template" in meta || "fixed_files" in meta) {
      if (typeof meta.template !== "string" || !meta.template || typeof meta.fixed_files !== "boolean"
        || !meta.file_rules || typeof meta.file_rules !== "object" || Array.isArray(meta.file_rules)) {
        throw new Error(`Incomplete template snapshot: ${id}`);
      }
      return [];
    }
    const policy = namespace === "case" && isDeepStrictEqual(meta.file_rules, {}) ? empty : importedPolicy(namespace);
    if ("file_rules" in meta && !isDeepStrictEqual(meta.file_rules, policy.file_rules)) {
      throw new Error(`Unknown legacy file rules: ${id}`);
    }
    return [{ tenant, namespace, id, policy }];
  });
}

const scope = "namespace IN ('case','memory')";
const key = "tenant=? AND namespace=? AND id=?";

// Normal EntryAPI updates advance revision and activity. This offline format conversion
// only adds system fields, preserving application data, timestamps and outstanding CAS.
export async function migrateTemplates(storage: VellumDriverConfig, dryRun: boolean) {
  if (storage.driver === "sqlite") {
    const db = new DatabaseSync(storage.path, { readOnly: dryRun });
    try {
      db.exec(dryRun ? "BEGIN" : "BEGIN IMMEDIATE");
      const rows = db.prepare(`SELECT tenant,namespace,id,meta_json AS value FROM entries WHERE ${scope}`).all();
      const changes = plan(rows as unknown as Row[]);
      if (!dryRun) {
        const update = db.prepare(`UPDATE entries SET meta_json=json_set(meta_json,
          '$.template', ?, '$.fixed_files', json(?), '$.file_rules', json(?)) WHERE ${key}`);
        for (const {tenant, namespace, id, policy} of changes) {
          const result = update.run(policy.template, JSON.stringify(policy.fixed_files), JSON.stringify(policy.file_rules), tenant, namespace, id);
          if (result.changes !== 1) throw new Error("Unexpected migration row count");
        }
      }
      db.exec("COMMIT");
      return { pending: changes.length, changed: dryRun ? 0 : changes.length };
    } finally {
      db.close(); // SQLite rolls back any uncommitted transaction.
    }
  }

  const schema = storage.schema ?? "public";
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(schema)) throw new Error("Invalid schema");
  const table = `"${schema}".entries`;
  // Use the same PostgreSQL driver as the pinned Vellum storage implementation.
  const { Client } = createRequire(import.meta.resolve("@dandi007/vellum"))("pg");
  const db = new Client({ connectionString: storage.connectionString });
  await db.connect();
  try {
    await db.query(dryRun ? "BEGIN READ ONLY" : "BEGIN");
    if (!dryRun) await db.query(`LOCK TABLE ${table} IN SHARE ROW EXCLUSIVE MODE NOWAIT`);
    const result = await db.query(`SELECT tenant,namespace,id,meta::text AS value FROM ${table} WHERE ${scope}`);
    const changes = plan(result.rows);
    if (!dryRun && changes.length) {
      const updated = await db.query(`UPDATE ${table} e SET meta=e.meta || p.policy
        FROM jsonb_to_recordset($1::jsonb) AS p(tenant text, namespace text, id text, policy jsonb)
        WHERE e.tenant=p.tenant AND e.namespace=p.namespace AND e.id=p.id`, [JSON.stringify(changes)]);
      if (updated.rowCount !== changes.length) throw new Error("Unexpected migration row count");
    }
    await db.query("COMMIT");
    return { pending: changes.length, changed: dryRun ? 0 : changes.length };
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  } finally {
    await db.end();
  }
}
