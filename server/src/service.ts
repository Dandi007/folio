import { randomBytes } from "node:crypto";
import type { FolioStore } from "./store/interface.js";
import { FolioError, type ActorContext, type CaseKind, type CaseKindFilter, type EditOp, type FolioWarning } from "./types.js";
import {
  APPEND_ONLY_FILES,
  appendLedgerBlock,
  applyAtomicEdits,
  assertNoNul,
  buildDefaultIndex,
  checkIndexSizeWarning,
  formatEntryDate,
  GOLDEN_ORDER_FILENAME,
  HISTORY_FILENAME,
  INDEX_FILENAME,
  normalizeIsoTimestamp,
  normalizeTags,
  parseEntryNumbers,
  renderGoldenOrderEntry,
  renderHistoryEntry,
  sliceLineRange,
  validateCaseKind,
  validateCaseKindFilter,
  validateDescription,
  validateFileBody,
  validateFilename,
  validateNonEmptyText,
  validateSingleLine,
  validateTitle,
} from "./validation.js";

function generateCaseId(kind: CaseKind = "case"): string {
  const prefix = kind === "memory" ? "m" : "c";
  return `${prefix}-${randomBytes(4).toString("hex")}`;
}

function assertWriteScope(actor: ActorContext): void {
  if (actor.scope !== "write") {
    throw new FolioError("FORBIDDEN", "Read-only credential cannot perform write operations");
  }
}

export class FolioService {
  constructor(private readonly store: FolioStore) {}

  list(
    actor: ActorContext,
    params: {
      case_id?: string;
      kind?: CaseKindFilter;
      pinned?: boolean;
      updated_since?: string;
      tag?: string;
      include_archived?: boolean;
      limit?: number;
      cursor?: string;
    },
  ) {
    if (params.case_id !== undefined) {
      if (typeof params.case_id !== "string" || params.case_id.length === 0) {
        throw new FolioError("INVALID_INPUT", "case_id must be a non-empty string");
      }
      const c = this.store.getCase(actor.tenant, params.case_id);
      if (!c) {
        throw new FolioError("NOT_FOUND", `Case '${params.case_id}' not found`);
      }
      const files = this.store.listFileMetas(actor.tenant, params.case_id).map((f) => ({
        filename: f.filename,
        revision: f.revision,
        lines: f.lines,
        bytes: f.bytes,
        updated_at: f.updated_at,
        updated_by: f.updated_by,
      }));
      return {
        case_id: c.id,
        case: {
          id: c.id,
          kind: c.kind,
          title: c.title,
          description: c.description,
          pinned: c.pinned,
          archived: c.archived,
          tags: c.tags,
          revision: c.revision,
          created_at: c.created_at,
          updated_at: c.updated_at,
          created_by: c.created_by,
          updated_by: c.updated_by,
        },
        files,
      };
    }

    const kind = validateCaseKindFilter(params.kind, "case");
    if (params.pinned !== undefined && typeof params.pinned !== "boolean") {
      throw new FolioError("INVALID_INPUT", "pinned must be a boolean");
    }
    if (params.include_archived !== undefined && typeof params.include_archived !== "boolean") {
      throw new FolioError("INVALID_INPUT", "include_archived must be a boolean");
    }
    const updatedSince =
      params.updated_since === undefined ? undefined : normalizeIsoTimestamp("updated_since", params.updated_since);

    const limit = params.limit === undefined ? 50 : params.limit;
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
      throw new FolioError("INVALID_INPUT", "limit must be an integer between 1 and 200");
    }

    const res = this.store.listCases({
      tenant: actor.tenant,
      kind,
      pinned: params.pinned,
      updated_since: updatedSince,
      tag: params.tag,
      include_archived: Boolean(params.include_archived),
      limit,
      cursor: params.cursor,
    });

    return {
      cases: res.cases.map((c) => ({
        id: c.id,
        kind: c.kind,
        title: c.title,
        description: c.description,
        pinned: c.pinned,
        archived: c.archived,
        tags: c.tags,
        revision: c.revision,
        created_at: c.created_at,
        updated_at: c.updated_at,
        created_by: c.created_by,
        updated_by: c.updated_by,
      })),
      next_cursor: res.next_cursor,
    };
  }

  search(
    actor: ActorContext,
    params: { q: string; case_id?: string; kind?: CaseKindFilter; include_archived?: boolean; limit?: number },
  ) {
    if (typeof params.q !== "string" || params.q.trim().length === 0) {
      throw new FolioError("INVALID_INPUT", "q must be a non-empty string");
    }
    const kind = validateCaseKindFilter(params.kind, "all");
    if (params.include_archived !== undefined && typeof params.include_archived !== "boolean") {
      throw new FolioError("INVALID_INPUT", "include_archived must be a boolean");
    }
    const limit = params.limit === undefined ? 20 : params.limit;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new FolioError("INVALID_INPUT", "limit must be an integer between 1 and 100");
    }

    if (params.case_id !== undefined) {
      const c = this.store.getCase(actor.tenant, params.case_id);
      if (!c) {
        throw new FolioError("NOT_FOUND", `Case '${params.case_id}' not found`);
      }
    }

    const hits = this.store.search({
      tenant: actor.tenant,
      q: params.q,
      case_id: params.case_id,
      kind,
      include_archived: params.include_archived !== undefined ? params.include_archived : Boolean(params.case_id),
      limit,
    });
    return { hits };
  }

  getMemoryIndex(actor: ActorContext) {
    const data = this.store.getMemoryIndexData(actor.tenant);
    const lines: string[] = [
      "<memory-index>",
      `## Memory (tenant: ${actor.tenant}) — ${data.active_count} active cards`,
      `本索引为置顶事实卡（pinned）；全量清单用 folio_list(kind="memory")，检索用 folio_search(kind="memory")，整卡用 folio_read(case_id)（Folio MCP）`,
    ];
    for (const card of data.pinned) {
      lines.push(`- [${card.id}] ${card.title}${card.description ? ` — ${card.description}` : ""}`);
    }
    const remaining = Math.max(0, data.active_count - data.pinned.length);
    if (remaining > 0) {
      lines.push(`（另有 ${remaining} 张未列出：用 folio_list(kind="memory") 或 folio_search(kind="memory") 查询）`);
    }
    lines.push("</memory-index>");
    const markdown = lines.join("\n");
    return {
      tenant: actor.tenant,
      active_count: data.active_count,
      pinned_count: data.pinned.length,
      markdown,
      hook_payload: {
        hookSpecificOutput: {
          hookEventName: "SessionStart",
          additionalContext: markdown,
        },
      },
    };
  }

  read(
    actor: ActorContext,
    params: {
      case_id: string;
      filename?: string;
      start_line?: number;
      end_line?: number;
      at_revision?: number;
    },
  ) {
    if (typeof params.case_id !== "string" || params.case_id.length === 0) {
      throw new FolioError("INVALID_INPUT", "case_id is required");
    }
    const c = this.store.getCase(actor.tenant, params.case_id);
    if (!c) {
      throw new FolioError("NOT_FOUND", `Case '${params.case_id}' not found`);
    }

    const filename = params.filename === undefined ? INDEX_FILENAME : validateFilename(params.filename);

    if (params.at_revision !== undefined) {
      if (!Number.isInteger(params.at_revision) || params.at_revision < 1) {
        throw new FolioError("INVALID_INPUT", "at_revision must be an integer >= 1");
      }
      const snap = this.store.getFileSnapshot(actor.tenant, c.id, filename, params.at_revision);
      if (!snap) {
        throw new FolioError("NOT_FOUND", `Snapshot ${c.id}/${filename}@r${params.at_revision} not found`);
      }
      const sliced = sliceLineRange(snap.body, params.start_line, params.end_line);
      return {
        case_id: c.id,
        filename: snap.filename,
        revision: snap.revision,
        lines: snap.lines,
        bytes: snap.bytes,
        created_at: snap.created_at,
        updated_at: snap.updated_at,
        created_by: snap.created_by,
        updated_by: snap.updated_by,
        ...sliced,
      };
    }

    const file = this.store.getFile(actor.tenant, c.id, filename, false);
    if (!file) {
      throw new FolioError("NOT_FOUND", `File '${c.id}/${filename}' not found`);
    }
    const sliced = sliceLineRange(file.body, params.start_line, params.end_line);
    return {
      case_id: c.id,
      filename: file.filename,
      revision: file.revision,
      lines: file.lines,
      bytes: file.bytes,
      created_at: file.created_at,
      updated_at: file.updated_at,
      created_by: file.created_by,
      updated_by: file.updated_by,
      ...sliced,
    };
  }

  createCase(
    actor: ActorContext,
    params: {
      title: string;
      kind?: CaseKind;
      description?: string;
      pinned?: boolean;
      index_body?: string;
      tags?: string[];
    },
  ) {
    assertWriteScope(actor);
    const kind = validateCaseKind(params.kind);
    const title = validateTitle(params.title);
    const description = validateDescription(params.description);
    if (params.pinned !== undefined && typeof params.pinned !== "boolean") {
      throw new FolioError("INVALID_INPUT", "pinned must be a boolean");
    }
    const pinned = Boolean(params.pinned);
    const tags = normalizeTags(params.tags);
    const rawIndex = params.index_body === undefined ? buildDefaultIndex(title, kind) : params.index_body;
    const validatedIndex = validateFileBody(rawIndex);
    const warnings = checkIndexSizeWarning(INDEX_FILENAME, validatedIndex.bytes);

    return this.store.withWriteTx(() => {
      const now = new Date().toISOString();
      let id = generateCaseId(kind);
      while (this.store.getCase(actor.tenant, id) !== null) {
        id = generateCaseId(kind);
      }

      const caseRec = {
        id,
        tenant: actor.tenant,
        kind,
        title,
        description,
        pinned,
        archived: false,
        tags,
        revision: 1,
        created_at: now,
        updated_at: now,
        created_by: actor.actor,
        updated_by: actor.actor,
      };
      this.store.insertCase(caseRec);

      this.store.upsertFileAndSnapshot({
        tenant: actor.tenant,
        case_id: id,
        filename: INDEX_FILENAME,
        body: validatedIndex.body,
        revision: 1,
        lines: validatedIndex.lines,
        bytes: validatedIndex.bytes,
        deleted: false,
        next_entry_no: 1,
        created_at: now,
        updated_at: now,
        created_by: actor.actor,
        updated_by: actor.actor,
      });

      if (kind === "case") {
        for (const ledger of [GOLDEN_ORDER_FILENAME, HISTORY_FILENAME]) {
          this.store.upsertFileAndSnapshot({
            tenant: actor.tenant,
            case_id: id,
            filename: ledger,
            body: "",
            revision: 1,
            lines: 0,
            bytes: 0,
            deleted: false,
            next_entry_no: 1,
            created_at: now,
            updated_at: now,
            created_by: actor.actor,
            updated_by: actor.actor,
          });
        }
      }

      return {
        id: caseRec.id,
        kind: caseRec.kind,
        title: caseRec.title,
        description: caseRec.description,
        pinned: caseRec.pinned,
        archived: caseRec.archived,
        tags: caseRec.tags,
        revision: caseRec.revision,
        created_at: caseRec.created_at,
        updated_at: caseRec.updated_at,
        created_by: caseRec.created_by,
        updated_by: caseRec.updated_by,
        ...(warnings.length > 0 ? { warnings } : {}),
      };
    });
  }

  updateCase(
    actor: ActorContext,
    params: {
      case_id: string;
      expected_revision: number;
      title?: string;
      description?: string;
      pinned?: boolean;
      archived?: boolean;
      tags?: string[];
    },
  ) {
    assertWriteScope(actor);
    if (!Number.isInteger(params.expected_revision) || params.expected_revision < 1) {
      throw new FolioError("INVALID_INPUT", "expected_revision must be an integer >= 1");
    }

    return this.store.withWriteTx(() => {
      const existing = this.store.getCase(actor.tenant, params.case_id);
      if (!existing) {
        throw new FolioError("NOT_FOUND", `Case '${params.case_id}' not found`);
      }
      const expected_revision = params.expected_revision;
      if (expected_revision !== existing.revision) {
        throw new FolioError(
          "REVISION_CONFLICT",
          `Case revision mismatch: expected ${expected_revision}, current is ${existing.revision}`,
          { current_revision: existing.revision },
        );
      }

      const nextTitle = params.title === undefined ? existing.title : validateTitle(params.title);
      const nextDescription =
        params.description === undefined ? existing.description : validateDescription(params.description);
      if (params.pinned !== undefined && typeof params.pinned !== "boolean") {
        throw new FolioError("INVALID_INPUT", "pinned must be a boolean");
      }
      const nextPinned = params.pinned === undefined ? existing.pinned : params.pinned;
      if (params.archived !== undefined && typeof params.archived !== "boolean") {
        throw new FolioError("INVALID_INPUT", "archived must be a boolean");
      }
      const nextArchived = params.archived === undefined ? existing.archived : params.archived;
      const nextTags = params.tags === undefined ? existing.tags : normalizeTags(params.tags);
      const nextRevision = existing.revision + 1;
      const now = new Date().toISOString();

      this.store.updateCaseMeta(actor.tenant, existing.id, {
        title: nextTitle,
        description: nextDescription,
        pinned: nextPinned,
        archived: nextArchived,
        tags: nextTags,
        revision: nextRevision,
        updated_at: now,
        updated_by: actor.actor,
      });

      return {
        id: existing.id,
        kind: existing.kind,
        title: nextTitle,
        description: nextDescription,
        pinned: nextPinned,
        archived: nextArchived,
        tags: nextTags,
        revision: nextRevision,
        updated_at: now,
        updated_by: actor.actor,
      };
    });
  }

  writeDoc(
    actor: ActorContext,
    params: {
      case_id: string;
      filename: string;
      body: string;
      expected_revision?: number;
    },
  ) {
    assertWriteScope(actor);
    const filename = validateFilename(params.filename);
    if (APPEND_ONLY_FILES.has(filename)) {
      throw new FolioError("APPEND_ONLY", `'${filename}' is append-only; use its dedicated append tool`);
    }
    const validated = validateFileBody(params.body);

    return this.store.withWriteTx(() => {
      const c = this.store.getCase(actor.tenant, params.case_id);
      if (!c) {
        throw new FolioError("NOT_FOUND", `Case '${params.case_id}' not found`);
      }
      if (c.kind === "memory" && filename !== INDEX_FILENAME) {
        throw new FolioError(
          "INVALID_INPUT",
          `Memory card '${c.id}' is a single-file record and only allows '${INDEX_FILENAME}'`,
        );
      }

      const existing = this.store.getFile(actor.tenant, c.id, filename, true);
      const alive = existing !== null && !existing.deleted;
      const expected_revision = params.expected_revision;

      if (alive) {
        if (expected_revision === undefined || expected_revision !== existing.revision) {
          throw new FolioError(
            "REVISION_CONFLICT",
            `File '${filename}' revision mismatch: expected ${expected_revision ?? "none"}, current is ${existing.revision}`,
            { current_revision: existing.revision },
          );
        }
      } else if (expected_revision !== undefined) {
        throw new FolioError("NOT_FOUND", `File '${c.id}/${filename}' does not exist to update at revision ${expected_revision}`);
      }

      const now = new Date().toISOString();
      const nextRev = existing ? existing.revision + 1 : 1;
      this.store.upsertFileAndSnapshot({
        tenant: actor.tenant,
        case_id: c.id,
        filename,
        body: validated.body,
        revision: nextRev,
        lines: validated.lines,
        bytes: validated.bytes,
        deleted: false,
        next_entry_no: 1,
        created_at: alive ? existing.created_at : now,
        updated_at: now,
        created_by: alive ? existing.created_by : actor.actor,
        updated_by: actor.actor,
      });
      this.store.touchCaseActivity(actor.tenant, c.id, now, actor.actor);

      const warnings: FolioWarning[] = checkIndexSizeWarning(filename, validated.bytes);
      return {
        case_id: c.id,
        filename,
        revision: nextRev,
        lines: validated.lines,
        bytes: validated.bytes,
        updated_at: now,
        updated_by: actor.actor,
        ...(warnings.length > 0 ? { warnings } : {}),
      };
    });
  }

  editDoc(
    actor: ActorContext,
    params: {
      case_id: string;
      filename: string;
      expected_revision: number;
      edits: EditOp[];
    },
  ) {
    assertWriteScope(actor);
    const filename = validateFilename(params.filename);
    if (APPEND_ONLY_FILES.has(filename)) {
      throw new FolioError("APPEND_ONLY", `'${filename}' is append-only; use its dedicated append tool`);
    }
    if (!Number.isInteger(params.expected_revision) || params.expected_revision < 1) {
      throw new FolioError("INVALID_INPUT", "expected_revision must be an integer >= 1");
    }

    return this.store.withWriteTx(() => {
      const c = this.store.getCase(actor.tenant, params.case_id);
      if (!c) {
        throw new FolioError("NOT_FOUND", `Case '${params.case_id}' not found`);
      }
      if (c.kind === "memory" && filename !== INDEX_FILENAME) {
        throw new FolioError(
          "INVALID_INPUT",
          `Memory card '${c.id}' is a single-file record and only allows '${INDEX_FILENAME}'`,
        );
      }
      const existing = this.store.getFile(actor.tenant, c.id, filename, false);
      if (!existing) {
        throw new FolioError("NOT_FOUND", `File '${c.id}/${filename}' not found`);
      }

      const expected_revision = params.expected_revision;
      if (expected_revision !== existing.revision) {
        throw new FolioError(
          "REVISION_CONFLICT",
          `File '${filename}' revision mismatch: expected ${expected_revision}, current is ${existing.revision}`,
          { current_revision: existing.revision },
        );
      }

      const nextBody = applyAtomicEdits(existing.body, params.edits);
      const validated = validateFileBody(nextBody);
      const now = new Date().toISOString();
      const nextRev = existing.revision + 1;

      this.store.upsertFileAndSnapshot({
        ...existing,
        body: validated.body,
        revision: nextRev,
        lines: validated.lines,
        bytes: validated.bytes,
        deleted: false,
        updated_at: now,
        updated_by: actor.actor,
      });
      this.store.touchCaseActivity(actor.tenant, c.id, now, actor.actor);

      const warnings = checkIndexSizeWarning(filename, validated.bytes);
      return {
        case_id: c.id,
        filename,
        revision: nextRev,
        lines: validated.lines,
        bytes: validated.bytes,
        updated_at: now,
        updated_by: actor.actor,
        ...(warnings.length > 0 ? { warnings } : {}),
      };
    });
  }

  deleteDoc(
    actor: ActorContext,
    params: { case_id: string; filename: string; expected_revision: number },
  ) {
    assertWriteScope(actor);
    const filename = validateFilename(params.filename);
    if (APPEND_ONLY_FILES.has(filename)) {
      throw new FolioError("APPEND_ONLY", `'${filename}' is append-only and cannot be deleted`);
    }
    if (filename === "index.md") {
      throw new FolioError("PROTECTED_FILE", "index.md is a protected first-class citizen and cannot be deleted");
    }
    if (!Number.isInteger(params.expected_revision) || params.expected_revision < 1) {
      throw new FolioError("INVALID_INPUT", "expected_revision must be an integer >= 1");
    }

    return this.store.withWriteTx(() => {
      const c = this.store.getCase(actor.tenant, params.case_id);
      if (!c) {
        throw new FolioError("NOT_FOUND", `Case '${params.case_id}' not found`);
      }
      if (c.kind === "memory" && filename !== INDEX_FILENAME) {
        throw new FolioError(
          "INVALID_INPUT",
          `Memory card '${c.id}' is a single-file record and only allows '${INDEX_FILENAME}'`,
        );
      }
      const existing = this.store.getFile(actor.tenant, c.id, filename, false);
      if (!existing) {
        throw new FolioError("NOT_FOUND", `File '${c.id}/${filename}' not found`);
      }

      const expected_revision = params.expected_revision;
      if (expected_revision !== existing.revision) {
        throw new FolioError(
          "REVISION_CONFLICT",
          `File '${filename}' revision mismatch: expected ${expected_revision}, current is ${existing.revision}`,
          { current_revision: existing.revision },
        );
      }

      const now = new Date().toISOString();
      this.store.markFileDeleted(actor.tenant, c.id, filename, now, actor.actor);
      this.store.touchCaseActivity(actor.tenant, c.id, now, actor.actor);
      return { case_id: c.id, filename, deleted: true, updated_at: now };
    });
  }

  addGoldenOrder(
    actor: ActorContext,
    params: {
      case_id: string;
      title: string;
      quote: string;
      source?: string;
      points?: string[];
      supersedes?: number[];
    },
  ) {
    assertWriteScope(actor);
    const title = validateSingleLine("title", params.title);
    const quote = validateNonEmptyText("quote", params.quote);
    const source = params.source === undefined ? undefined : validateSingleLine("source", params.source);

    let points: string[] | undefined;
    if (params.points !== undefined) {
      if (!Array.isArray(params.points)) {
        throw new FolioError("INVALID_INPUT", "points must be an array of strings");
      }
      points = params.points.map((pt, idx) => {
        if (typeof pt !== "string") {
          throw new FolioError("INVALID_INPUT", `points[${idx}] must be a string`);
        }
        assertNoNul(`points[${idx}]`, pt);
        return pt;
      });
    }

    let supersedes: number[] | undefined;
    if (params.supersedes !== undefined) {
      if (!Array.isArray(params.supersedes)) {
        throw new FolioError("INVALID_INPUT", "supersedes must be an array of positive integers");
      }
      for (const n of params.supersedes) {
        if (!Number.isInteger(n) || n < 1) {
          throw new FolioError("INVALID_INPUT", `Invalid supersedes entry number: ${String(n)}`);
        }
      }
      supersedes = [...new Set(params.supersedes)];
    }

    return this.store.withWriteTx(() => {
      const c = this.store.getCase(actor.tenant, params.case_id);
      if (!c) {
        throw new FolioError("NOT_FOUND", `Case '${params.case_id}' not found`);
      }
      if (c.kind === "memory") {
        throw new FolioError(
          "INVALID_INPUT",
          `Memory card '${c.id}' is a single-file final-state record and does not support golden-order.md`,
        );
      }
      const ledger = this.store.getFile(actor.tenant, c.id, GOLDEN_ORDER_FILENAME, false);
      if (!ledger) {
        throw new FolioError("NOT_FOUND", `Ledger '${GOLDEN_ORDER_FILENAME}' missing in case '${c.id}'`);
      }

      if (supersedes) {
        const existingEntries = parseEntryNumbers(ledger.body);
        for (const n of supersedes) {
          if (!existingEntries.has(n)) {
            throw new FolioError("SUPERSEDES_NOT_FOUND", `Golden Order entry #${n} does not exist`);
          }
        }
      }

      const nowDate = new Date();
      const now = nowDate.toISOString();
      const entryNo = ledger.next_entry_no;
      const block = renderGoldenOrderEntry(entryNo, formatEntryDate(nowDate), {
        title,
        quote,
        source,
        points,
        supersedes,
      });
      const nextBody = appendLedgerBlock(ledger.body, "# Golden Order", block);
      const validated = validateFileBody(nextBody);
      const nextRev = ledger.revision + 1;

      this.store.upsertFileAndSnapshot({
        ...ledger,
        body: validated.body,
        revision: nextRev,
        lines: validated.lines,
        bytes: validated.bytes,
        next_entry_no: entryNo + 1,
        updated_at: now,
        updated_by: actor.actor,
      });
      this.store.touchCaseActivity(actor.tenant, c.id, now, actor.actor);

      return {
        case_id: c.id,
        filename: GOLDEN_ORDER_FILENAME,
        entry: entryNo,
        revision: nextRev,
        lines: validated.lines,
        bytes: validated.bytes,
        updated_at: now,
      };
    });
  }

  appendHistory(
    actor: ActorContext,
    params: { case_id: string; title: string; body: string },
  ) {
    assertWriteScope(actor);
    const title = validateSingleLine("title", params.title);
    const entryBody = validateNonEmptyText("body", params.body);

    return this.store.withWriteTx(() => {
      const c = this.store.getCase(actor.tenant, params.case_id);
      if (!c) {
        throw new FolioError("NOT_FOUND", `Case '${params.case_id}' not found`);
      }
      if (c.kind === "memory") {
        throw new FolioError(
          "INVALID_INPUT",
          `Memory card '${c.id}' is a single-file final-state record and does not support history.md`,
        );
      }
      const ledger = this.store.getFile(actor.tenant, c.id, HISTORY_FILENAME, false);
      if (!ledger) {
        throw new FolioError("NOT_FOUND", `Ledger '${HISTORY_FILENAME}' missing in case '${c.id}'`);
      }

      const nowDate = new Date();
      const now = nowDate.toISOString();
      const entryNo = ledger.next_entry_no;
      const block = renderHistoryEntry(entryNo, formatEntryDate(nowDate), {
        title,
        body: entryBody,
      });
      const nextBody = appendLedgerBlock(ledger.body, "# History", block);
      const validated = validateFileBody(nextBody);
      const nextRev = ledger.revision + 1;

      this.store.upsertFileAndSnapshot({
        ...ledger,
        body: validated.body,
        revision: nextRev,
        lines: validated.lines,
        bytes: validated.bytes,
        next_entry_no: entryNo + 1,
        updated_at: now,
        updated_by: actor.actor,
      });
      this.store.touchCaseActivity(actor.tenant, c.id, now, actor.actor);

      return {
        case_id: c.id,
        filename: HISTORY_FILENAME,
        entry: entryNo,
        revision: nextRev,
        lines: validated.lines,
        bytes: validated.bytes,
        updated_at: now,
      };
    });
  }
}
