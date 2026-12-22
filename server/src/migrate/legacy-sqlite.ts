import { importedPolicy } from "./templates.js";
import { createHash } from "node:crypto";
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
  scope: string;
  label: string;
  created_at: string;
  expires_at: string | null;
  revoked_at: string | null;
}

const VELLUM_ACTOR_RE = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/;

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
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

/**
 * Preserves valid actor identities strictly; only fills a fallback when the legacy field is empty/null.
 * Rejects non-empty incompatible actors loudly with primary-key context instead of silently rewriting audit trails.
 */
function strictActor(raw: string | null | undefined, contextKey: string, fallback = "migration"): string {
  const s = (raw ?? "").trim();
  if (s.length === 0) return fallback;
  if (!VELLUM_ACTOR_RE.test(s)) {
    throw new Error(`Incompatible legacy actor '${s}' at ${contextKey} (must match ${VELLUM_ACTOR_RE})`);
  }
  return s;
}

function strictTokenScope(raw: string | null | undefined, tokenId: string): "read" | "write" {
  if (raw === "read" || raw === "write") return raw;
  throw new Error(`Invalid legacy token scope '${String(raw)}' on token '${tokenId}'; expected 'read' or 'write'`);
}

export interface LegacySqliteInspection {
  hasLegacySchema: boolean;
  hasStagedTables: boolean;
  maxBodyBytes: number;
}

/** Read-only inspection of a SQLite path to detect legacy Folio tables and maximum body size before any write. */
export function inspectLegacySqlite(sqlitePath: string): LegacySqliteInspection {
  if (sqlitePath === ":memory:" || !existsSync(sqlitePath)) {
    return { hasLegacySchema: false, hasStagedTables: false, maxBodyBytes: 0 };
  }
  const db = new DatabaseSync(sqlitePath, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    const hasStaged = hasTable(db, `${LEGACY_PREFIX}cases`);
    const hasLegacy = hasTable(db, "cases");
    if (!hasStaged && !hasLegacy) {
      return { hasLegacySchema: false, hasStagedTables: false, maxBodyBytes: 0 };
    }
    const prefix = hasStaged ? LEGACY_PREFIX : "";
    let maxBodyBytes = 0;
    for (const tbl of [`${prefix}files`, `${prefix}file_snapshots`]) {
      if (hasTable(db, tbl)) {
        const row = db
          .prepare(`SELECT MAX(LENGTH(CAST(body AS BLOB))) AS m FROM ${tbl}`)
          .get() as { m?: number | null } | undefined;
        if (row?.m && Number(row.m) > maxBodyBytes) {
          maxBodyBytes = Number(row.m);
        }
      }
    }
    return { hasLegacySchema: hasLegacy || hasStaged, hasStagedTables: hasStaged, maxBodyBytes };
  } finally {
    db.close();
  }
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
      const pk = `${c.tenant}/${c.id}`;
      const createdAt = normalizeIso(c.created_at, new Date(0).toISOString());
      const updatedAt = normalizeIso(c.updated_at, createdAt);
      const createdBy = strictActor(c.created_by, `${pk}.created_by`);
      const updatedBy = strictActor(c.updated_by, `${pk}.updated_by`, createdBy);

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
        const fpk = `${pk}/${f.filename}`;
        const fRev = Math.max(1, Number(f.revision) || 1);
        const fCreatedAt = normalizeIso(f.created_at, createdAt);
        const fUpdatedAt = normalizeIso(f.updated_at, updatedAt);
        const fCreatedBy = strictActor(f.created_by, `${fpk}.created_by`, createdBy);
        const fUpdatedBy = strictActor(f.updated_by, `${fpk}.updated_by`, updatedBy);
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
            createdBy: strictActor(s.created_by, `${fpk}@r${sRev}.created_by`, fCreatedBy),
            updatedBy: strictActor(s.updated_by, `${fpk}@r${sRev}.updated_by`, fUpdatedBy),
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
          ...importedPolicy(kind),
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
          actor: strictActor(t.actor, `token:${t.id}.actor`, "token-actor"),
          scope: strictTokenScope(t.scope, t.id),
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

/**
 * Verifies per-key content SHA-256 (files + snapshots) and token state between a legacy SQLite source
 * and a target Vellum store. Throws with exact key on any discrepancy.
 */
export async function verifyLegacyMigrationParity(
  sqlitePath: string,
  vellum: Vellum,
  tablePrefix = "",
): Promise<{ verifiedEntries: number; verifiedFiles: number; verifiedSnapshots: number; verifiedTokens: number }> {
  const targetFiles = new Map<string, string>(); // tenant|ns|id|file -> rev|deleted|sha
  const targetSnaps = new Map<string, string>(); // tenant|ns|id|file|rev -> sha
  const targetTokens = new Map<string, string>(); // id -> hash|tenant|actor|scope|revoked|expires

  for await (const row of vellum.exportRows({ includeTokens: true })) {
    if (row.kind === "entry") {
      for (const f of row.files) {
        targetFiles.set(
          `${row.tenant}|${row.namespace}|${row.id}|${f.filename}`,
          `${f.revision}|${f.deletedAt ? "1" : "0"}|${sha256Hex(f.body)}`,
        );
        for (const s of f.snapshots) {
          targetSnaps.set(
            `${row.tenant}|${row.namespace}|${row.id}|${f.filename}|${s.revision}`,
            sha256Hex(s.body),
          );
        }
      }
    } else if (row.kind === "token") {
      targetTokens.set(
        row.id,
        `${row.tokenHash}|${row.tenant}|${row.actor}|${row.scope}|${row.revokedAt ?? ""}|${row.expiresAt ?? ""}`,
      );
    }
  }

  let verifiedEntries = 0;
  let verifiedFiles = 0;
  let verifiedSnapshots = 0;
  let verifiedTokens = 0;

  for await (const src of readLegacyFolioSqliteRows(sqlitePath, tablePrefix)) {
    if (src.kind === "entry") {
      verifiedEntries += 1;
      for (const f of src.files) {
        const fKey = `${src.tenant}|${src.namespace}|${src.id}|${f.filename}`;
        const want = `${f.revision}|${f.deletedAt ? "1" : "0"}|${sha256Hex(f.body)}`;
        const got = targetFiles.get(fKey);
        if (got !== want) {
          throw new Error(`Legacy upgrade verification mismatch on file '${fKey}': target does not match source`);
        }
        verifiedFiles += 1;
        for (const s of f.snapshots) {
          const sKey = `${fKey}|${s.revision}`;
          const wantSnap = sha256Hex(s.body);
          if (targetSnaps.get(sKey) !== wantSnap) {
            throw new Error(`Legacy upgrade verification mismatch on snapshot '${sKey}'`);
          }
          verifiedSnapshots += 1;
        }
      }
    } else if (src.kind === "token") {
      const wantTok = `${src.tokenHash}|${src.tenant}|${src.actor}|${src.scope}|${src.revokedAt ?? ""}|${src.expiresAt ?? ""}`;
      if (targetTokens.get(src.id) !== wantTok) {
        throw new Error(`Legacy upgrade verification mismatch on token '${src.id}'`);
      }
      verifiedTokens += 1;
    }
  }

  return { verifiedEntries, verifiedFiles, verifiedSnapshots, verifiedTokens };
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
 * Step 2 (after openVellum): stream staged `_legacy_v1_*` tables into Vellum, verify per-key content
 * and token parity, and ONLY drop staged tables after 100% verification succeeds.
 */
export async function finishLegacySqliteUpgrade(sqlitePath: string, vellum: Vellum): Promise<void> {
  await vellum.importRows(readLegacyFolioSqliteRows(sqlitePath, LEGACY_PREFIX), { skipExisting: true });
  await verifyLegacyMigrationParity(sqlitePath, vellum, LEGACY_PREFIX);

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
