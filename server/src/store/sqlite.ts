import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  FolioError,
  type CaseKind,
  type CaseRecord,
  type FileRecord,
  type FileSnapshotRecord,
  type SearchHit,
  type TokenRecord,
} from "../types.js";
import type {
  FileMetaRecord,
  FolioStore,
  ListCasesFilter,
  ListCasesResult,
  MemoryIndexData,
  SearchFilter,
} from "./interface.js";

interface RawCaseRow {
  tenant: string;
  id: string;
  kind: string;
  title: string;
  description: string;
  pinned: number;
  archived: number;
  tags_json: string;
  revision: number;
  created_at: string;
  updated_at: string;
  created_by: string;
  updated_by: string;
}

interface RawSearchFileRow extends RawFileRow {
  case_kind: string;
}

interface RawFileRow {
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

interface RawSnapshotRow {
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

interface RawTokenRow {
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

function encodeCursor(updatedAt: string, id: string): string {
  return Buffer.from(JSON.stringify({ u: updatedAt, i: id }), "utf8").toString("base64url");
}

function decodeCursor(cursor: string): { updatedAt: string; id: string } {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as { u?: unknown; i?: unknown };
    if (typeof parsed.u !== "string" || typeof parsed.i !== "string") {
      throw new Error("bad cursor shape");
    }
    return { updatedAt: parsed.u, id: parsed.i };
  } catch {
    throw new FolioError("INVALID_INPUT", "Invalid pagination cursor");
  }
}

function toCase(row: RawCaseRow): CaseRecord {
  const kind: CaseKind = row.kind === "memory" ? "memory" : "case";
  return {
    id: row.id,
    tenant: row.tenant,
    kind,
    title: row.title,
    description: row.description ?? "",
    pinned: Boolean(row.pinned),
    archived: row.archived !== 0,
    tags: JSON.parse(row.tags_json) as string[],
    revision: row.revision,
    created_at: row.created_at,
    updated_at: row.updated_at,
    created_by: row.created_by,
    updated_by: row.updated_by,
  };
}

function toFile(row: RawFileRow): FileRecord {
  return {
    tenant: row.tenant,
    case_id: row.case_id,
    filename: row.filename,
    body: row.body,
    revision: row.revision,
    lines: row.lines,
    bytes: row.bytes,
    deleted: row.deleted !== 0,
    next_entry_no: row.next_entry_no,
    created_at: row.created_at,
    updated_at: row.updated_at,
    created_by: row.created_by,
    updated_by: row.updated_by,
  };
}

function locateFirstHitLine(body: string, query: string): { line: number; snippet: string } {
  const lowerBody = body.toLowerCase();
  const lowerQ = query.toLowerCase();
  const idx = lowerBody.indexOf(lowerQ);
  const allLines = body.split("\n");
  if (idx === -1) {
    return { line: 1, snippet: (allLines[0] ?? "").slice(0, 200) };
  }
  const lineNo = body.slice(0, idx).split("\n").length;
  const lineText = allLines[lineNo - 1] ?? "";
  return { line: lineNo, snippet: lineText.slice(0, 200) };
}

function escapeFtsPhrase(q: string): string {
  return `"${q.replaceAll('"', '""')}"`;
}

export class SqliteFolioStore implements FolioStore {
  private readonly db: DatabaseSync;
  private inTx = false;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    // CRITICAL: set busy_timeout FIRST before any PRAGMA or DDL that acquires a write lock
    // (prevents SQLITE_BUSY when multiple stdio processes cold-start against a fresh DB simultaneously).
    // Keep busy_timeout short (2.5s) and synchronous=FULL in WAL mode so committed writes
    // (including token revocations) survive sudden host power loss without stalling HTTP threads.
    this.db.exec("PRAGMA busy_timeout = 2500;");
    this.withBusyRetry(() => {
      this.db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA foreign_keys = ON;
        PRAGMA synchronous = FULL;
      `);
    });
    this.withWriteTx(() => this.migrateSchema());
  }

  private withBusyRetry<T>(fn: () => T): T {
    const deadline = Date.now() + 5000;
    let attempt = 0;
    while (true) {
      attempt += 1;
      try {
        return fn();
      } catch (err) {
        const msg = String(err);
        if ((msg.includes("SQLITE_BUSY") || msg.includes("database is locked")) && Date.now() < deadline) {
          const delayMs = Math.min(100, 10 * attempt);
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs);
          continue;
        }
        throw err;
      }
    }
  }

  private migrateSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS cases (
        tenant TEXT NOT NULL,
        id TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'case',
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        pinned INTEGER NOT NULL DEFAULT 0,
        archived INTEGER NOT NULL DEFAULT 0,
        tags_json TEXT NOT NULL DEFAULT '[]',
        revision INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        created_by TEXT NOT NULL,
        updated_by TEXT NOT NULL,
        PRIMARY KEY (tenant, id)
      );

      CREATE INDEX IF NOT EXISTS idx_cases_recency
        ON cases (tenant, archived, updated_at DESC, id DESC);

      CREATE TABLE IF NOT EXISTS files (
        tenant TEXT NOT NULL,
        case_id TEXT NOT NULL,
        filename TEXT NOT NULL,
        body TEXT NOT NULL,
        revision INTEGER NOT NULL,
        lines INTEGER NOT NULL,
        bytes INTEGER NOT NULL,
        deleted INTEGER NOT NULL DEFAULT 0,
        next_entry_no INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        created_by TEXT NOT NULL,
        updated_by TEXT NOT NULL,
        PRIMARY KEY (tenant, case_id, filename),
        FOREIGN KEY (tenant, case_id) REFERENCES cases (tenant, id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS file_snapshots (
        tenant TEXT NOT NULL,
        case_id TEXT NOT NULL,
        filename TEXT NOT NULL,
        revision INTEGER NOT NULL,
        body TEXT NOT NULL,
        lines INTEGER NOT NULL,
        bytes INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        created_by TEXT NOT NULL,
        updated_by TEXT NOT NULL,
        PRIMARY KEY (tenant, case_id, filename, revision)
      );

      CREATE TABLE IF NOT EXISTS tokens (
        id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL UNIQUE,
        tenant TEXT NOT NULL,
        actor TEXT NOT NULL,
        scope TEXT NOT NULL,
        label TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        expires_at TEXT,
        revoked_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_tokens_tenant ON tokens (tenant);
    `);

    // Seamlessly upgrade pre-v1.1 `cases` tables missing kind/description/pinned columns
    const caseCols = new Set(
      (this.db.prepare("PRAGMA table_info(cases)").all() as Array<{ name: string }>).map((c) => c.name),
    );
    if (!caseCols.has("kind")) {
      this.db.exec("ALTER TABLE cases ADD COLUMN kind TEXT NOT NULL DEFAULT 'case';");
    }
    if (!caseCols.has("description")) {
      this.db.exec("ALTER TABLE cases ADD COLUMN description TEXT NOT NULL DEFAULT '';");
    }
    if (!caseCols.has("pinned")) {
      this.db.exec("ALTER TABLE cases ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;");
    }
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_cases_kind_recency
        ON cases (tenant, kind, archived, updated_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_cases_memory_pinned
        ON cases (tenant, kind, archived, pinned, title);
    `);

    // Ensure external-content FTS5 schema; seamlessly upgrade legacy non-external-content tables
    const ftsRow = this.db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'files_fts'")
      .get() as { sql?: string } | undefined;

    const needsUpgrade = Boolean(ftsRow?.sql && !ftsRow.sql.includes("content='files'"));
    if (needsUpgrade) {
      this.db.exec("DROP TABLE files_fts;");
    }

    if (!ftsRow || needsUpgrade) {
      this.db.exec(`
        CREATE VIRTUAL TABLE files_fts USING fts5(
          body,
          content='files',
          content_rowid='rowid',
          tokenize='trigram'
        );
      `);
      if (needsUpgrade) {
        this.db.exec("INSERT INTO files_fts (rowid, body) SELECT rowid, body FROM files WHERE deleted = 0;");
      }
    }
  }

  close(): void {
    this.db.close();
  }

  withWriteTx<T>(fn: () => T): T {
    if (this.inTx) {
      return fn();
    }
    const deadline = Date.now() + 5000;
    let attempt = 0;
    while (true) {
      attempt += 1;
      try {
        this.db.exec("BEGIN IMMEDIATE");
        this.inTx = true;
        try {
          const result = fn();
          this.db.exec("COMMIT");
          return result;
        } catch (err) {
          try {
            this.db.exec("ROLLBACK");
          } catch {
            // ignore rollback failure if connection already rolled back
          }
          throw err;
        } finally {
          this.inTx = false;
        }
      } catch (err) {
        const msg = String(err);
        if ((msg.includes("SQLITE_BUSY") || msg.includes("database is locked")) && Date.now() < deadline) {
          const delayMs = Math.min(100, 10 * attempt);
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs);
          continue;
        }
        throw err;
      }
    }
  }

  async withWriteTxAsync<T>(fn: () => Promise<T>): Promise<T> {
    if (this.inTx) {
      return fn();
    }
    const deadline = Date.now() + 5000;
    let attempt = 0;
    while (true) {
      attempt += 1;
      try {
        this.db.exec("BEGIN IMMEDIATE");
        this.inTx = true;
        break;
      } catch (err) {
        const msg = String(err);
        if ((msg.includes("SQLITE_BUSY") || msg.includes("database is locked")) && Date.now() < deadline) {
          const delayMs = Math.min(100, 10 * attempt);
          await new Promise((r) => setTimeout(r, delayMs));
          continue;
        }
        throw err;
      }
    }
    try {
      const result = await fn();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore rollback failure if connection already rolled back
      }
      throw err;
    } finally {
      this.inTx = false;
    }
  }

  getCase(tenant: string, caseId: string): CaseRecord | null {
    const row = this.db
      .prepare("SELECT * FROM cases WHERE tenant = ? AND id = ?")
      .get(tenant, caseId) as RawCaseRow | undefined;
    return row ? toCase(row) : null;
  }

  insertCase(c: CaseRecord): void {
    this.db
      .prepare(
        `INSERT INTO cases (tenant, id, kind, title, description, pinned, archived, tags_json, revision, created_at, updated_at, created_by, updated_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        c.tenant,
        c.id,
        c.kind,
        c.title,
        c.description,
        c.pinned ? 1 : 0,
        c.archived ? 1 : 0,
        JSON.stringify(c.tags),
        c.revision,
        c.created_at,
        c.updated_at,
        c.created_by,
        c.updated_by,
      );
  }

  updateCaseMeta(
    tenant: string,
    caseId: string,
    patch: {
      title: string;
      description: string;
      pinned: boolean;
      archived: boolean;
      tags: string[];
      revision: number;
      updated_at: string;
      updated_by: string;
    },
  ): void {
    this.db
      .prepare(
        `UPDATE cases
         SET title = ?, description = ?, pinned = ?, archived = ?, tags_json = ?, revision = ?, updated_at = ?, updated_by = ?
         WHERE tenant = ? AND id = ?`,
      )
      .run(
        patch.title,
        patch.description,
        patch.pinned ? 1 : 0,
        patch.archived ? 1 : 0,
        JSON.stringify(patch.tags),
        patch.revision,
        patch.updated_at,
        patch.updated_by,
        tenant,
        caseId,
      );
  }

  touchCaseActivity(tenant: string, caseId: string, updatedAt: string, _updatedBy: string): void {
    // INV-4: Refresh updated_at without altering archived flag.
    this.db
      .prepare("UPDATE cases SET updated_at = ? WHERE tenant = ? AND id = ?")
      .run(updatedAt, tenant, caseId);
  }

  listCases(filter: ListCasesFilter): ListCasesResult {
    const clauses: string[] = ["tenant = ?"];
    const params: Array<string | number> = [filter.tenant];

    if (filter.kind && filter.kind !== "all") {
      clauses.push("kind = ?");
      params.push(filter.kind);
    }
    if (filter.pinned !== undefined) {
      clauses.push("pinned = ?");
      params.push(filter.pinned ? 1 : 0);
    }
    if (!filter.include_archived) {
      clauses.push("archived = 0");
    }
    if (filter.updated_since) {
      clauses.push("updated_at >= ?");
      params.push(filter.updated_since);
    }
    if (filter.tag) {
      const normalizedTag = filter.tag.trim().toLowerCase();
      if (normalizedTag.length > 0) {
        clauses.push("EXISTS (SELECT 1 FROM json_each(cases.tags_json) WHERE value = ?)");
        params.push(normalizedTag);
      }
    }
    if (filter.cursor) {
      const { updatedAt, id } = decodeCursor(filter.cursor);
      clauses.push("(updated_at < ? OR (updated_at = ? AND id < ?))");
      params.push(updatedAt, updatedAt, id);
    }

    params.push(filter.limit + 1);
    const sql = `SELECT * FROM cases WHERE ${clauses.join(" AND ")} ORDER BY updated_at DESC, id DESC LIMIT ?`;
    const rows = this.db.prepare(sql).all(...params) as unknown as RawCaseRow[];

    const matched = rows.map(toCase);
    let nextCursor: string | null = null;
    if (matched.length > filter.limit) {
      matched.pop();
      const last = matched[matched.length - 1];
      if (last) {
        nextCursor = encodeCursor(last.updated_at, last.id);
      }
    }

    return { cases: matched, next_cursor: nextCursor };
  }

  getMemoryIndexData(tenant: string): MemoryIndexData {
    const countRow = this.db
      .prepare("SELECT COUNT(*) AS n FROM cases WHERE tenant = ? AND kind = 'memory' AND archived = 0")
      .get(tenant) as { n: number };
    const pinnedRows = this.db
      .prepare(
        "SELECT * FROM cases WHERE tenant = ? AND kind = 'memory' AND archived = 0 AND pinned = 1 ORDER BY title ASC, id ASC",
      )
      .all(tenant) as unknown as RawCaseRow[];
    return {
      active_count: Number(countRow?.n ?? 0),
      pinned: pinnedRows.map(toCase),
    };
  }

  getFile(tenant: string, caseId: string, filename: string, includeDeleted = false): FileRecord | null {
    const sql = includeDeleted
      ? "SELECT * FROM files WHERE tenant = ? AND case_id = ? AND filename = ?"
      : "SELECT * FROM files WHERE tenant = ? AND case_id = ? AND filename = ? AND deleted = 0";
    const row = this.db.prepare(sql).get(tenant, caseId, filename) as RawFileRow | undefined;
    return row ? toFile(row) : null;
  }

  listFileMetas(tenant: string, caseId: string): FileMetaRecord[] {
    const rows = this.db
      .prepare(
        `SELECT tenant, case_id, filename, revision, lines, bytes, deleted, next_entry_no,
                created_at, updated_at, created_by, updated_by
         FROM files
         WHERE tenant = ? AND case_id = ? AND deleted = 0
         ORDER BY filename ASC`,
      )
      .all(tenant, caseId) as unknown as Array<Omit<RawFileRow, "body">>;
    return rows.map((row) => ({
      tenant: row.tenant,
      case_id: row.case_id,
      filename: row.filename,
      revision: row.revision,
      lines: row.lines,
      bytes: row.bytes,
      deleted: row.deleted !== 0,
      next_entry_no: row.next_entry_no,
      created_at: row.created_at,
      updated_at: row.updated_at,
      created_by: row.created_by,
      updated_by: row.updated_by,
    }));
  }

  listFiles(tenant: string, caseId: string): FileRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM files WHERE tenant = ? AND case_id = ? AND deleted = 0 ORDER BY filename ASC")
      .all(tenant, caseId) as unknown as RawFileRow[];
    return rows.map(toFile);
  }

  upsertFileAndSnapshot(file: FileRecord, opts?: { skipFts?: boolean; overwriteCreateMeta?: boolean }): void {
    const skipFts = Boolean(opts?.skipFts);
    const overwriteCreateMeta = Boolean(opts?.overwriteCreateMeta);
    let prev: { rowid: number; body: string; deleted: number } | undefined;
    if (!skipFts) {
      prev = this.db
        .prepare("SELECT rowid, body, deleted FROM files WHERE tenant = ? AND case_id = ? AND filename = ?")
        .get(file.tenant, file.case_id, file.filename) as
        | { rowid: number; body: string; deleted: number }
        | undefined;
    }

    const createAtExpr = overwriteCreateMeta
      ? "excluded.created_at"
      : "CASE WHEN files.deleted = 1 THEN excluded.created_at ELSE files.created_at END";
    const createByExpr = overwriteCreateMeta
      ? "excluded.created_by"
      : "CASE WHEN files.deleted = 1 THEN excluded.created_by ELSE files.created_by END";

    const row = this.db
      .prepare(
        `INSERT INTO files (
           tenant, case_id, filename, body, revision, lines, bytes, deleted, next_entry_no,
           created_at, updated_at, created_by, updated_by
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(tenant, case_id, filename) DO UPDATE SET
           body = excluded.body,
           revision = excluded.revision,
           lines = excluded.lines,
           bytes = excluded.bytes,
           deleted = excluded.deleted,
           next_entry_no = excluded.next_entry_no,
           created_at = ${createAtExpr},
           created_by = ${createByExpr},
           updated_at = excluded.updated_at,
           updated_by = excluded.updated_by
         RETURNING rowid`,
      )
      .get(
        file.tenant,
        file.case_id,
        file.filename,
        file.body,
        file.revision,
        file.lines,
        file.bytes,
        file.deleted ? 1 : 0,
        file.next_entry_no,
        file.created_at,
        file.updated_at,
        file.created_by,
        file.updated_by,
      ) as { rowid: number };

    this.db
      .prepare(
        `INSERT OR REPLACE INTO file_snapshots (
           tenant, case_id, filename, revision, body, lines, bytes,
           created_at, updated_at, created_by, updated_by
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        file.tenant,
        file.case_id,
        file.filename,
        file.revision,
        file.body,
        file.lines,
        file.bytes,
        file.created_at,
        file.updated_at,
        file.created_by,
        file.updated_by,
      );

    if (!skipFts) {
      // Keep external-content FTS5 index synchronized in O(1) via rowid
      if (prev && prev.deleted === 0) {
        this.db
          .prepare("INSERT INTO files_fts(files_fts, rowid, body) VALUES('delete', ?, ?)")
          .run(prev.rowid, prev.body);
      }
      if (!file.deleted) {
        this.db
          .prepare("INSERT INTO files_fts(rowid, body) VALUES(?, ?)")
          .run(row.rowid, file.body);
      }
    }
  }

  insertFileSnapshot(snap: FileSnapshotRecord): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO file_snapshots (
           tenant, case_id, filename, revision, body, lines, bytes,
           created_at, updated_at, created_by, updated_by
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        snap.tenant,
        snap.case_id,
        snap.filename,
        snap.revision,
        snap.body,
        snap.lines,
        snap.bytes,
        snap.created_at,
        snap.updated_at,
        snap.created_by,
        snap.updated_by,
      );
  }

  markFileDeleted(tenant: string, caseId: string, filename: string, updatedAt: string, updatedBy: string): void {
    const prev = this.db
      .prepare("SELECT rowid, body, deleted FROM files WHERE tenant = ? AND case_id = ? AND filename = ?")
      .get(tenant, caseId, filename) as { rowid: number; body: string; deleted: number } | undefined;

    this.db
      .prepare(
        "UPDATE files SET deleted = 1, updated_at = ?, updated_by = ? WHERE tenant = ? AND case_id = ? AND filename = ?",
      )
      .run(updatedAt, updatedBy, tenant, caseId, filename);

    if (prev && prev.deleted === 0) {
      this.db
        .prepare("INSERT INTO files_fts(files_fts, rowid, body) VALUES('delete', ?, ?)")
        .run(prev.rowid, prev.body);
    }
  }

  getFileSnapshot(tenant: string, caseId: string, filename: string, revision: number): FileSnapshotRecord | null {
    const row = this.db
      .prepare(
        "SELECT * FROM file_snapshots WHERE tenant = ? AND case_id = ? AND filename = ? AND revision = ?",
      )
      .get(tenant, caseId, filename, revision) as RawSnapshotRow | undefined;
    return row ?? null;
  }

  search(filter: SearchFilter): SearchHit[] {
    const q = filter.q.trim();
    if (q.length === 0) return [];

    const useFts = [...q].length >= 3;
    const params: Array<string | number> = [];
    let rows: RawSearchFileRow[] = [];

    if (useFts) {
      const phrase = escapeFtsPhrase(q);
      const clauses = [
        "files_fts MATCH ?",
        "f.deleted = 0",
        "AND f.tenant = ?",
      ];
      params.push(phrase, filter.tenant);
      if (filter.kind && filter.kind !== "all") {
        clauses.push("AND c.kind = ?");
        params.push(filter.kind);
      }
      if (!filter.include_archived) {
        clauses.push("AND c.archived = 0");
      }
      if (filter.case_id) {
        clauses.push("AND f.case_id = ?");
        params.push(filter.case_id);
      }
      params.push(filter.limit);

      const sql = `
        SELECT f.*, c.kind AS case_kind
        FROM files_fts
        JOIN files f
          ON f.rowid = files_fts.rowid
        JOIN cases c
          ON c.tenant = f.tenant
         AND c.id = f.case_id
        WHERE ${clauses[0]} AND ${clauses[1]} ${clauses.slice(2).join(" ")}
        ORDER BY f.updated_at DESC
        LIMIT ?
      `;
      try {
        rows = this.db.prepare(sql).all(...params) as unknown as RawSearchFileRow[];
      } catch (err) {
        const msg = String(err);
        if (msg.includes("fts5") || msg.includes("syntax error")) {
          rows = this.searchSubstringFallback(filter, q);
        } else {
          throw err;
        }
      }
    } else {
      rows = this.searchSubstringFallback(filter, q);
    }

    return rows.map((row) => {
      const { line, snippet } = locateFirstHitLine(row.body, q);
      return {
        case_id: row.case_id,
        kind: row.case_kind === "memory" ? "memory" : "case",
        filename: row.filename,
        line,
        snippet,
        revision: row.revision,
        lines: row.lines,
        bytes: row.bytes,
      };
    });
  }

  private searchSubstringFallback(filter: SearchFilter, q: string): RawSearchFileRow[] {
    const clauses: string[] = ["f.deleted = 0", "AND f.tenant = ?", "AND instr(lower(f.body), lower(?)) > 0"];
    const params: Array<string | number> = [filter.tenant, q];
    if (filter.kind && filter.kind !== "all") {
      clauses.push("AND c.kind = ?");
      params.push(filter.kind);
    }
    if (!filter.include_archived) {
      clauses.push("AND c.archived = 0");
    }
    if (filter.case_id) {
      clauses.push("AND f.case_id = ?");
      params.push(filter.case_id);
    }
    params.push(filter.limit);

    const sql = `
      SELECT f.*, c.kind AS case_kind
      FROM files f
      JOIN cases c
        ON c.tenant = f.tenant
       AND c.id = f.case_id
      WHERE ${clauses[0]} ${clauses.slice(1).join(" ")}
      ORDER BY f.updated_at DESC
      LIMIT ?
    `;
    return this.db.prepare(sql).all(...params) as unknown as RawSearchFileRow[];
  }

  rebuildSearchIndex(): number {
    return this.withWriteTx(() => {
      this.db.exec("INSERT INTO files_fts(files_fts) VALUES('delete-all')");
      const res = this.db
        .prepare("INSERT INTO files_fts (rowid, body) SELECT rowid, body FROM files WHERE deleted = 0")
        .run();
      return Number(res.changes);
    });
  }

  insertToken(rec: TokenRecord): void {
    this.withWriteTx(() => {
      this.db
        .prepare(
          `INSERT INTO tokens (id, token_hash, tenant, actor, scope, label, created_at, expires_at, revoked_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          rec.id,
          rec.token_hash,
          rec.tenant,
          rec.actor,
          rec.scope,
          rec.label,
          rec.created_at,
          rec.expires_at,
          rec.revoked_at,
        );
    });
  }

  findTokenByHash(tokenHash: string): TokenRecord | null {
    const row = this.db
      .prepare("SELECT * FROM tokens WHERE token_hash = ?")
      .get(tokenHash) as RawTokenRow | undefined;
    return row ?? null;
  }

  revokeToken(id: string, revokedAt: string): boolean {
    return this.withWriteTx(() => {
      const res = this.db
        .prepare("UPDATE tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL")
        .run(revokedAt, id);
      return Number(res.changes) > 0;
    });
  }

  listTokens(tenant?: string): TokenRecord[] {
    if (tenant) {
      return this.db
        .prepare("SELECT * FROM tokens WHERE tenant = ? ORDER BY created_at DESC")
        .all(tenant) as unknown as RawTokenRow[];
    }
    return this.db
      .prepare("SELECT * FROM tokens ORDER BY created_at DESC")
      .all() as unknown as RawTokenRow[];
  }
}
