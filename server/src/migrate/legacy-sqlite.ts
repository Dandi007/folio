import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type {
  ExportEntryRow,
  ExportFileRow,
  ExportRow,
  ExportSnapshotRow,
  ExportTokenRow,
  Vellum,
} from "@dandi007/vellum";
import { CASE_NAMESPACE, MEMORY_NAMESPACE } from "../storage.js";
import { countLines, utf8Bytes } from "../validation.js";

interface LegacyCaseRow {
  tenant: string;
  id: string;
  kind?: string;
  title: string;
  description?: string;
  pinned?: number;
  archived: number;
  tags_json: string;
  revision: number;
  created_at: string;
  updated_at: string;
  created_by: string;
  updated_by: string;
}

interface LegacyFileRow {
  tenant: string;
  case_id: string;
  filename: string;
  body: string;
  revision: number;
  lines: number;
  bytes: number;
  deleted: number;
  next_entry_no: number;
  created_at: string;
  updated_at: string;
  created_by: string;
  updated_by: string;
}

interface LegacySnapshotRow {
  tenant: string;
  case_id: string;
  filename: string;
  revision: number;
  body: string;
  lines: number;
  bytes: number;
  created_at: string;
  updated_at: string;
  created_by: string;
  updated_by: string;
}

interface LegacyTokenRow {
  id: string;
  token_hash: string;
  tenant: string;
  actor: string;
  scope: "read" | "write";
  label: string;
  created_at: string;
  expires_at: string | null;
  revoked_at: string | null;
}

function hasTable(db: DatabaseSync, tableName: string): boolean {
  const row = db
    .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(tableName) as { ok?: number } | undefined;
  return Boolean(row?.ok);
}

function getColumnSet(db: DatabaseSync, tableName: string): Set<string> {
  const cols = db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name: string }>;
  return new Set(cols.map((c) => c.name));
}

function normalizeIso(raw: string | null | undefined, fallback: string): string {
  if (!raw) return fallback;
  const ms = Date.parse(raw);
  return Number.isNaN(ms) ? fallback : new Date(ms).toISOString();
}

function normalizeActor(raw: string | null | undefined, fallback = "migration"): string {
  const s = (raw ?? "").trim();
  return /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/.test(s) ? s : fallback;
}

/**
 * Streams all cases, memory cards, files, snapshots, and tokens from a legacy v0.1 Folio SQLite DB
 * as Vellum ExportRows, keeping memory usage bounded per entry.
 */
export async function* readLegacyFolioSqliteRows(
  sqlitePath: string,
  tablePrefix = "",
): AsyncIterable<ExportRow> {
  const db = new DatabaseSync(sqlitePath, { readOnly: true });
  try {
    const casesTbl = `${tablePrefix}cases`;
    const filesTbl = `${tablePrefix}files`;
    const snapsTbl = `${tablePrefix}file_snapshots`;
    const tokensTbl = `${tablePrefix}tokens`;

    if (!hasTable(db, casesTbl)) {
      return;
    }

    const caseCols = getColumnSet(db, casesTbl);
    const hasFiles = hasTable(db, filesTbl);
    const hasSnapshots = hasTable(db, snapsTbl);
    const hasTokens = hasTable(db, tokensTbl);

    const selectCaseSql = `
      SELECT tenant, id,
        ${caseCols.has("kind") ? "kind" : "'case' AS kind"},
        title,
        ${caseCols.has("description") ? "description" : "'' AS description"},
        ${caseCols.has("pinned") ? "pinned" : "0 AS pinned"},
        archived, tags_json, revision, created_at, updated_at, created_by, updated_by
      FROM ${casesTbl}
      ORDER BY tenant, id
    `;

    const filesStmt = hasFiles
      ? db.prepare(`SELECT * FROM ${filesTbl} WHERE tenant = ? AND case_id = ? ORDER BY filename`)
      : null;
    const snapsStmt = hasSnapshots
      ? db.prepare(
          `SELECT * FROM ${snapsTbl} WHERE tenant = ? AND case_id = ? AND filename = ? ORDER BY revision ASC`,
        )
      : null;

    const allCases = db.prepare(selectCaseSql).all() as unknown as LegacyCaseRow[];
    for (const c of allCases) {
      const kind = c.kind === "memory" ? MEMORY_NAMESPACE : CASE_NAMESPACE;
      const createdAt = normalizeIso(c.created_at, new Date(0).toISOString());
      const updatedAt = normalizeIso(c.updated_at, createdAt);
      const createdBy = normalizeActor(c.created_by, "migration");
      const updatedBy = normalizeActor(c.updated_by, createdBy);

      let tags: string[] = [];
      try {
        const parsed = JSON.parse(c.tags_json || "[]");
        if (Array.isArray(parsed)) {
          tags = parsed.filter((x): x is string => typeof x === "string" && x.trim().length > 0);
        }
      } catch {
        tags = [];
      }

      const rawFiles = filesStmt ? (filesStmt.all(c.tenant, c.id) as unknown as LegacyFileRow[]) : [];
      const files: ExportFileRow[] = [];

      for (const f of rawFiles) {
        const fRev = Math.max(1, Number(f.revision) || 1);
        const fCreatedAt = normalizeIso(f.created_at, createdAt);
        const fUpdatedAt = normalizeIso(f.updated_at, updatedAt);
        const fCreatedBy = normalizeActor(f.created_by, createdBy);
        const fUpdatedBy = normalizeActor(f.updated_by, updatedBy);
        const fDeletedAt = f.deleted ? fUpdatedAt : null;

        const rawSnaps = snapsStmt
          ? (snapsStmt.all(c.tenant, c.id, f.filename) as unknown as LegacySnapshotRow[])
          : [];
        const snapMap = new Map<number, ExportSnapshotRow>();
        for (const s of rawSnaps) {
          const sRev = Number(s.revision);
          if (!Number.isInteger(sRev) || sRev < 1 || sRev > fRev) continue;
          const sBody = typeof s.body === "string" ? s.body : "";
          snapMap.set(sRev, {
            revision: sRev,
            body: sBody,
            lines: countLines(sBody),
            bytes: utf8Bytes(sBody),
            createdAt: normalizeIso(s.created_at, fCreatedAt),
            updatedAt: normalizeIso(s.updated_at, fUpdatedAt),
            createdBy: normalizeActor(s.created_by, fCreatedBy),
            updatedBy: normalizeActor(s.updated_by, fUpdatedBy),
          });
        }
        if (!snapMap.has(fRev)) {
          const fBody = typeof f.body === "string" ? f.body : "";
          snapMap.set(fRev, {
            revision: fRev,
            body: fBody,
            lines: countLines(fBody),
            bytes: utf8Bytes(fBody),
            createdAt: fCreatedAt,
            updatedAt: fUpdatedAt,
            createdBy: fCreatedBy,
            updatedBy: fUpdatedBy,
          });
        }

        const fBody = typeof f.body === "string" ? f.body : "";
        files.push({
          filename: f.filename,
          body: fBody,
          revision: fRev,
          lines: countLines(fBody),
          bytes: utf8Bytes(fBody),
          nextSeq: Math.max(1, Number(f.next_entry_no) || 1),
          deletedAt: fDeletedAt,
          createdAt: fCreatedAt,
          updatedAt: fUpdatedAt,
          createdBy: fCreatedBy,
          updatedBy: fUpdatedBy,
          snapshots: [...snapMap.values()].sort((a, b) => a.revision - b.revision),
        });
      }

      const entryRow: ExportEntryRow = {
        kind: "entry",
        tenant: c.tenant,
        namespace: kind,
        id: c.id,
        title: c.title,
        archived: Boolean(c.archived),
        tags,
        meta: {
          description: typeof c.description === "string" ? c.description : "",
          pinned: Boolean(c.pinned),
        },
        revision: Math.max(1, Number(c.revision) || 1),
        deletedAt: null,
        createdAt,
        updatedAt,
        createdBy,
        updatedBy,
        files,
      };
      yield entryRow;
    }

    if (hasTokens) {
      const tokens = db.prepare(`SELECT * FROM ${tokensTbl} ORDER BY id`).all() as unknown as LegacyTokenRow[];
      for (const t of tokens) {
        const tokenRow: ExportTokenRow = {
          kind: "token",
          id: t.id,
          tokenHash: t.token_hash,
          tenant: t.tenant,
          actor: normalizeActor(t.actor, "token-actor"),
          scope: t.scope === "read" ? "read" : "write",
          namespaces: null,
          label: t.label ?? "",
          createdAt: normalizeIso(t.created_at, new Date(0).toISOString()),
          expiresAt: t.expires_at ? normalizeIso(t.expires_at, new Date(0).toISOString()) : null,
          revokedAt: t.revoked_at ? normalizeIso(t.revoked_at, new Date(0).toISOString()) : null,
        };
        yield tokenRow;
      }
    }
  } finally {
    db.close();
  }
}

const LEGACY_PREFIX = "_legacy_v1_";

/**
 * Step 1 (before openVellum): if sqlitePath contains legacy v0.1 Folio tables (`cases`),
 * atomically rename them out of the way so Vellum can initialize its own `files`/`tokens` schema cleanly.
 */
export function stageLegacySqliteTablesIfNeeded(sqlitePath: string): boolean {
  if (sqlitePath === ":memory:" || !existsSync(sqlitePath)) return false;
  const db = new DatabaseSync(sqlitePath);
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    if (hasTable(db, `${LEGACY_PREFIX}cases`)) {
      return true;
    }
    if (!hasTable(db, "cases")) {
      return false;
    }
    db.exec("BEGIN IMMEDIATE;");
    try {
      db.exec(`ALTER TABLE cases RENAME TO ${LEGACY_PREFIX}cases;`);
      if (hasTable(db, "files") && !getColumnSet(db, "files").has("namespace")) {
        db.exec(`ALTER TABLE files RENAME TO ${LEGACY_PREFIX}files;`);
      }
      if (hasTable(db, "file_snapshots")) {
        db.exec(`ALTER TABLE file_snapshots RENAME TO ${LEGACY_PREFIX}file_snapshots;`);
      }
      if (hasTable(db, "tokens") && !getColumnSet(db, "tokens").has("namespaces_json")) {
        db.exec(`ALTER TABLE tokens RENAME TO ${LEGACY_PREFIX}tokens;`);
      }
      if (hasTable(db, "files_fts")) {
        db.exec("DROP TABLE files_fts;");
      }
      db.exec("COMMIT;");
    } catch (err) {
      db.exec("ROLLBACK;");
      throw err;
    }
    return true;
  } finally {
    db.close();
  }
}

/**
 * Step 2 (after openVellum): stream staged `_legacy_v1_*` tables into Vellum and drop them upon success.
 */
export async function finishLegacySqliteUpgrade(sqlitePath: string, vellum: Vellum): Promise<void> {
  await vellum.importRows(readLegacyFolioSqliteRows(sqlitePath, LEGACY_PREFIX), { skipExisting: true });
  const db = new DatabaseSync(sqlitePath);
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    db.exec("BEGIN IMMEDIATE;");
    try {
      for (const tbl of ["cases", "files", "file_snapshots", "tokens"]) {
        if (hasTable(db, `${LEGACY_PREFIX}${tbl}`)) {
          db.exec(`DROP TABLE ${LEGACY_PREFIX}${tbl};`);
        }
      }
      db.exec("COMMIT;");
    } catch (err) {
      db.exec("ROLLBACK;");
      throw err;
    }
  } finally {
    db.close();
  }
}
