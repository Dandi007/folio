import { createHash, randomBytes } from "node:crypto";
import { VellumError, type EntryRecord, type Vellum } from "@dandi007/vellum";
import { CASE_NAMESPACE, MEMORY_NAMESPACE } from "./storage.js";
import {
  FolioError,
  type ActorContext,
  type CaseKind,
  type CaseKindFilter,
  type EditOp,
  type FolioErrorCode,
  type FolioWarning,
  type SearchHit,
} from "./types.js";
import {
  assertNoNul,
  buildDefaultIndex,
  checkIndexSizeWarning,
  formatEntryDate,
  GOLDEN_ORDER_FILENAME,
  HISTORY_FILENAME,
  INDEX_FILENAME,
  normalizeIsoTimestamp,
  mergeMetadata,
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
  validateFilenamePrefix,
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

function toFolioError(err: unknown): never {
  if (err instanceof FolioError) throw err;
  if (err instanceof VellumError) {
    const mappedCode: FolioErrorCode =
      err.code === "NOT_FOUND" ||
      err.code === "REVISION_CONFLICT" ||
      err.code === "EDIT_NOT_FOUND" ||
      err.code === "EDIT_AMBIGUOUS" ||
      err.code === "INVALID_INPUT" ||
      err.code === "FORBIDDEN" ||
      err.code === "BINARY_FILE" ||
      err.code === "CONTENT_KIND_MISMATCH" ||
      err.code === "STORAGE_UNAVAILABLE"
        ? err.code
        : "INVALID_INPUT";
    throw new FolioError(mappedCode, err.message, err.details);
  }
  throw err;
}

function encodeDownloadPath(caseId: string, filename: string, atRevision?: number): string {
  const encodedPath = filename
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
  const base = `/v1/cases/${encodeURIComponent(caseId)}/files/${encodedPath}`;
  return atRevision !== undefined ? `${base}?at_revision=${atRevision}` : base;
}

// Frozen compatibility defaults for entries created before per-instance rules.
const WORK_V1 = {
  [INDEX_FILENAME]: "protected",
  [GOLDEN_ORDER_FILENAME]: "append_only",
  [HISTORY_FILENAME]: "append_only",
} as const;

function fileRule(entry: EntryRecord, filename: string) {
  if (entry.namespace === MEMORY_NAMESPACE) return filename === INDEX_FILENAME ? "protected" : undefined;
  const rules = (entry.meta?.["file_rules"] ?? WORK_V1) as Record<string, "protected" | "append_only">;
  return Object.hasOwn(rules, filename) ? rules[filename] : undefined;
}

function assertFileOperation(entry: EntryRecord, filename: string, operation: "text" | "binary" | "delete" | "append") {
  const rule = fileRule(entry, filename);
  if (operation === "append") {
    if (rule !== "append_only") throw new FolioError("INVALID_INPUT", `'${filename}' is not a ledger`);
  } else if (rule === "append_only") {
    throw new FolioError("APPEND_ONLY", `'${filename}' is append-only; use its dedicated append tool`);
  } else if (rule === "protected" && operation !== "text") {
    throw new FolioError("PROTECTED_FILE", `'${filename}' is protected and text-only`);
  }
  return rule;
}

function scaffold(kind: CaseKind, title: string, template?: string, indexBody?: string) {
  if (kind === "memory" && template !== undefined) {
    throw new FolioError("INVALID_INPUT", "Memory Cards do not accept template");
  }
  if (template === "empty") {
    if (indexBody !== undefined) throw new FolioError("INVALID_INPUT", "Empty Cases cannot specify index_body");
    return { initialFiles: [], rules: {}, warnings: [] };
  }
  if (template !== undefined && template !== "work") {
    throw new FolioError("INVALID_INPUT", "template must be work or empty");
  }
  const index = validateFileBody(indexBody ?? buildDefaultIndex(title, kind));
  const initialFiles = [{ filename: INDEX_FILENAME, body: index.body }];
  if (kind === "case") {
    initialFiles.push({ filename: GOLDEN_ORDER_FILENAME, body: "" }, { filename: HISTORY_FILENAME, body: "" });
  }
  return {
    initialFiles,
    rules: WORK_V1,
    warnings: checkIndexSizeWarning(INDEX_FILENAME, index.bytes),
  };
}

function toCaseDto(entry: EntryRecord) {
  const kind: CaseKind = entry.namespace === MEMORY_NAMESPACE ? "memory" : "case";
  const description = typeof entry.meta?.["description"] === "string" ? entry.meta["description"] : "";
  const pinned = Boolean(entry.meta?.["pinned"]);
  return {
    id: entry.id,
    kind,
    title: entry.title,
    description,
    pinned,
    metadata: entry.meta?.["metadata"] ?? {},
    archived: entry.archived,
    tags: entry.tags,
    revision: entry.revision,
    created_at: entry.createdAt,
    updated_at: entry.updatedAt,
    created_by: entry.createdBy,
    updated_by: entry.updatedBy,
  };
}

function encodeCursor(updatedAt: string, id: string): string {
  return Buffer.from(JSON.stringify({ u: updatedAt, i: id }), "utf8").toString("base64url");
}

function isNamespaceAllowed(actor: ActorContext, ns: CaseKind): boolean {
  if (actor.namespaces === undefined) return true;
  return actor.namespaces.includes(ns);
}

function resolvePermittedNamespaces(actor: ActorContext, kind: CaseKindFilter): CaseKind[] {
  if (kind === "all") {
    const allowed: CaseKind[] = [];
    if (isNamespaceAllowed(actor, "case")) allowed.push("case");
    if (isNamespaceAllowed(actor, "memory")) allowed.push("memory");
    if (allowed.length === 0) {
      throw new FolioError("FORBIDDEN", "Credential is not authorized for 'case' or 'memory' namespaces");
    }
    return allowed;
  }
  if (!isNamespaceAllowed(actor, kind)) {
    throw new FolioError("FORBIDDEN", `Credential is not authorized for namespace '${kind}'`);
  }
  return [kind];
}

function compareEntriesDesc(a: EntryRecord, b: EntryRecord): number {
  if (a.updatedAt !== b.updatedAt) {
    return a.updatedAt > b.updatedAt ? -1 : 1;
  }
  if (a.id !== b.id) {
    return a.id > b.id ? -1 : 1;
  }
  return 0;
}

export class FolioService {
  constructor(private readonly vellum: Vellum) {}

  private async resolveCase(actor: ActorContext, caseId: string): Promise<{ kind: CaseKind; entry: EntryRecord } | null> {
    if (typeof caseId !== "string" || caseId.length === 0) {
      throw new FolioError("INVALID_INPUT", "case_id must be a non-empty string");
    }
    const order: CaseKind[] = caseId.startsWith("m-") ? ["memory", "case"] : ["case", "memory"];
    const permitted = order.filter((ns) => isNamespaceAllowed(actor, ns));
    if (permitted.length === 0) {
      throw new FolioError("FORBIDDEN", "Credential is not authorized for 'case' or 'memory' namespaces");
    }
    for (const kind of permitted) {
      try {
        const entry = await this.vellum.entries(kind).getEntry(actor, caseId);
        if (entry) return { kind, entry };
      } catch (err) {
        if (err instanceof VellumError && err.code === "INVALID_INPUT") {
          return null;
        }
        toFolioError(err);
      }
    }
    return null;
  }

  async list(
    actor: ActorContext,
    params: {
      case_id?: string;
      prefix?: string;
      kind?: CaseKindFilter;
      pinned?: boolean;
      metadata_filter?: Record<string, unknown>;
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
      if (params.metadata_filter !== undefined) {
        throw new FolioError("INVALID_INPUT", "metadata_filter requires collection listing");
      }
      const prefix = params.prefix === undefined ? undefined : validateFilenamePrefix(params.prefix);
      const resolved = await this.resolveCase(actor, params.case_id);
      if (!resolved) {
        throw new FolioError("NOT_FOUND", `Case '${params.case_id}' not found`);
      }
      try {
        const files = (
          await this.vellum
            .entries(resolved.kind)
            .listFiles(actor, resolved.entry.id, prefix !== undefined ? { prefix } : undefined)
        ).map((f) => ({
          filename: f.filename,
          rule: fileRule(resolved.entry, f.filename),
          content_kind: f.contentKind,
          mime_type: f.mimeType,
          sha256: f.sha256,
          revision: f.revision,
          lines: f.lines,
          bytes: f.bytes,
          updated_at: f.updatedAt,
          updated_by: f.updatedBy,
        }));
        return {
          case_id: resolved.entry.id,
          case: toCaseDto(resolved.entry),
          files,
        };
      } catch (err) {
        toFolioError(err);
      }
    }

    if (params.prefix !== undefined) {
      throw new FolioError("INVALID_INPUT", "prefix filter requires case_id");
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

    const normalizedTag =
      params.tag === undefined ? undefined : params.tag.trim().toLowerCase() || undefined;
    const metaFilter = {
      ...(params.pinned !== undefined ? { pinned: params.pinned } : {}),
      ...(params.metadata_filter && Object.keys(params.metadata_filter).length ? { metadata: params.metadata_filter } : {}),
    };
    const filter = {
      includeArchived: Boolean(params.include_archived),
      ...(normalizedTag !== undefined ? { tag: normalizedTag } : {}),
      ...(updatedSince !== undefined ? { updatedSince } : {}),
      ...(Object.keys(metaFilter).length ? { metaFilter } : {}),
      ...(params.cursor !== undefined ? { cursor: params.cursor } : {}),
    };

    const permitted = resolvePermittedNamespaces(actor, kind);

    try {
      if (permitted.length === 1) {
        const res = await this.vellum.entries(permitted[0]).listEntries(actor, { ...filter, limit });
        return {
          cases: res.items.map(toCaseDto),
          next_cursor: res.nextCursor,
        };
      }

      // Exact two-way merge across `case` and `memory` namespaces using the same (updatedAt DESC, id DESC) cursor.
      const fetchLimit = Math.min(200, limit + 1);
      const [caseRes, memRes] = await Promise.all([
        this.vellum.entries(CASE_NAMESPACE).listEntries(actor, { ...filter, limit: fetchLimit }),
        this.vellum.entries(MEMORY_NAMESPACE).listEntries(actor, { ...filter, limit: fetchLimit }),
      ]);
      const combined = [...caseRes.items, ...memRes.items].sort(compareEntriesDesc);
      const hasMore = combined.length > limit || caseRes.nextCursor !== null || memRes.nextCursor !== null;
      const page = combined.slice(0, limit);
      const last = page[page.length - 1];
      return {
        cases: page.map(toCaseDto),
        next_cursor: hasMore && last ? encodeCursor(last.updatedAt, last.id) : null,
      };
    } catch (err) {
      toFolioError(err);
    }
  }

  async search(
    actor: ActorContext,
    params: { q: string; case_id?: string; kind?: CaseKindFilter; include_archived?: boolean; limit?: number },
  ): Promise<{ hits: SearchHit[] }> {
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

    let namespaces: CaseKind[] = resolvePermittedNamespaces(actor, kind);
    if (params.case_id !== undefined) {
      const resolved = await this.resolveCase(actor, params.case_id);
      if (!resolved) {
        throw new FolioError("NOT_FOUND", `Case '${params.case_id}' not found`);
      }
      if (!namespaces.includes(resolved.kind)) {
        return { hits: [] };
      }
      namespaces = [resolved.kind];
    }

    try {
      const res = await this.vellum.search(actor, {
        namespace: namespaces,
        ...(params.case_id !== undefined ? { entryId: params.case_id } : {}),
        query: params.q,
        includeArchived: params.include_archived !== undefined ? params.include_archived : Boolean(params.case_id),
        limit: Math.min(100, limit * 2 + 10),
      });

      const hits: SearchHit[] = res.items
        .filter((h) => h.lines > 0 || h.line === 0)
        .slice(0, limit)
        .map((h) => ({
          case_id: h.entryId,
          kind: h.namespace === MEMORY_NAMESPACE ? "memory" : "case",
          filename: h.filename,
          line: h.line,
          snippet: h.snippet,
          revision: h.fileRevision,
          lines: h.lines,
          bytes: h.bytes,
        }));
      return { hits };
    } catch (err) {
      toFolioError(err);
    }
  }

  async getMemoryIndex(actor: ActorContext) {
    let activeCount = 0;
    const pinned: Array<ReturnType<typeof toCaseDto>> = [];
    let cursor: string | undefined;

    try {
      while (true) {
        const res = await this.vellum.entries(MEMORY_NAMESPACE).listEntries(actor, {
          includeArchived: false,
          limit: 200,
          ...(cursor ? { cursor } : {}),
        });
        activeCount += res.items.length;
        for (const item of res.items) {
          const dto = toCaseDto(item);
          if (dto.pinned) pinned.push(dto);
        }
        if (!res.nextCursor) break;
        cursor = res.nextCursor;
      }
    } catch (err) {
      toFolioError(err);
    }

    const lines: string[] = [
      "<memory-index>",
      `## Memory (tenant: ${actor.tenant}) — ${activeCount} active cards`,
      `本索引为置顶事实卡（pinned）；全量清单用 folio_list(kind="memory")，检索用 folio_search(kind="memory")，整卡用 folio_read(case_id)（Folio MCP）`,
    ];
    for (const card of pinned) {
      lines.push(`- [${card.id}] ${card.title}${card.description ? ` — ${card.description}` : ""}`);
    }
    const remaining = Math.max(0, activeCount - pinned.length);
    if (remaining > 0) {
      lines.push(`（另有 ${remaining} 张未列出：用 folio_list(kind="memory") 或 folio_search(kind="memory") 查询）`);
    }
    lines.push("</memory-index>");
    const markdown = lines.join("\n");
    return {
      tenant: actor.tenant,
      active_count: activeCount,
      pinned_count: pinned.length,
      markdown,
      hook_payload: {
        hookSpecificOutput: {
          hookEventName: "SessionStart",
          additionalContext: markdown,
        },
      },
    };
  }

  async read(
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
    const resolved = await this.resolveCase(actor, params.case_id);
    if (!resolved) {
      throw new FolioError("NOT_FOUND", `Case '${params.case_id}' not found`);
    }

    const filename = params.filename === undefined ? INDEX_FILENAME : validateFilename(params.filename);
    if (params.at_revision !== undefined && (!Number.isInteger(params.at_revision) || params.at_revision < 1)) {
      throw new FolioError("INVALID_INPUT", "at_revision must be an integer >= 1");
    }

    try {
      const file = await this.vellum.entries(resolved.kind).readFile(actor, resolved.entry.id, filename, {
        ...(params.at_revision !== undefined ? { atRevision: params.at_revision } : {}),
        maxLines: Number.MAX_SAFE_INTEGER,
        maxBytes: Number.MAX_SAFE_INTEGER,
      });
      const sliced = sliceLineRange(file.body, params.start_line, params.end_line);
      return {
        case_id: resolved.entry.id,
        filename: file.filename,
        content_kind: "text" as const,
        mime_type: file.mimeType,
        revision: file.revision,
        lines: file.totalLines,
        bytes: file.bytes,
        created_at: file.createdAt,
        updated_at: file.updatedAt,
        created_by: file.createdBy,
        updated_by: file.updatedBy,
        ...sliced,
      };
    } catch (err) {
      if (err instanceof VellumError && err.code === "BINARY_FILE") {
        let meta:
          | {
              mimeType: string;
              sha256: string | null;
              revision: number;
              bytes: number;
              createdAt: string;
              updatedAt: string;
              createdBy: string;
              updatedBy: string;
            }
          | undefined;
        if (params.at_revision !== undefined) {
          const snaps = await this.vellum.entries(resolved.kind).listSnapshots(actor, resolved.entry.id, filename);
          const hit = snaps.find((s) => s.revision === params.at_revision);
          if (hit) meta = hit;
        } else {
          const live = await this.vellum.entries(resolved.kind).getFileMeta(actor, resolved.entry.id, filename);
          if (live) meta = live;
        }
        const revision =
          meta?.revision ?? (typeof err.details?.["revision"] === "number" ? err.details["revision"] : params.at_revision ?? 1);
        const bytes = meta?.bytes ?? (typeof err.details?.["bytes"] === "number" ? err.details["bytes"] : 0);
        const mimeType =
          meta?.mimeType ??
          (typeof err.details?.["mimeType"] === "string" ? err.details["mimeType"] : "application/octet-stream");
        const sha256 =
          meta?.sha256 ?? (typeof err.details?.["sha256"] === "string" ? err.details["sha256"] : null);
        return {
          case_id: resolved.entry.id,
          filename,
          content_kind: "binary" as const,
          mime_type: mimeType,
          sha256,
          revision,
          lines: 0,
          bytes,
          ...(meta
            ? {
                created_at: meta.createdAt,
                updated_at: meta.updatedAt,
                created_by: meta.createdBy,
                updated_by: meta.updatedBy,
              }
            : {}),
          download_path: encodeDownloadPath(resolved.entry.id, filename, params.at_revision),
          message:
            "Binary file cannot be returned as UTF-8 text; download raw bytes via HTTP GET at download_path or `folio-cli asset get`.",
        };
      }
      toFolioError(err);
    }
  }

  async writeBinaryDoc(
    actor: ActorContext,
    params: {
      case_id: string;
      filename: string;
      data: Uint8Array | AsyncIterable<Uint8Array>;
      mime_type?: string;
      expected_revision?: number;
    },
  ) {
    assertWriteScope(actor);
    const filename = validateFilename(params.filename);

    const resolved = await this.resolveCase(actor, params.case_id);
    if (!resolved) {
      throw new FolioError("NOT_FOUND", `Case '${params.case_id}' not found`);
    }
    assertFileOperation(resolved.entry, filename, "binary");
    if (resolved.kind === "memory" && filename !== INDEX_FILENAME) {
      throw new FolioError(
        "INVALID_INPUT",
        `Memory card '${resolved.entry.id}' is a single-file record and only allows '${INDEX_FILENAME}'`,
      );
    }

    if (params.expected_revision !== undefined) {
      if (!Number.isInteger(params.expected_revision)) {
        throw new FolioError("INVALID_INPUT", "expected_revision must be an integer");
      }
      if (params.expected_revision < 1) {
        const cur = await this.vellum.entries(resolved.kind).getFileMeta(actor, resolved.entry.id, filename);
        if (cur) {
          throw new FolioError(
            "REVISION_CONFLICT",
            `File '${filename}' revision mismatch: expected ${params.expected_revision}, current is ${cur.revision}`,
            { current_revision: cur.revision },
          );
        }
        throw new FolioError(
          "NOT_FOUND",
          `File '${resolved.entry.id}/${filename}' does not exist to update at revision ${params.expected_revision}`,
        );
      }
    }

    try {
      const receipt = await this.vellum.entries(resolved.kind).writeBinaryFile(actor, resolved.entry.id, filename, {
        data: params.data,
        ...(params.mime_type !== undefined ? { mimeType: params.mime_type } : {}),
        ...(params.expected_revision !== undefined ? { expectedRevision: params.expected_revision } : {}),
      });
      return {
        case_id: resolved.entry.id,
        filename,
        content_kind: "binary" as const,
        mime_type: receipt.mimeType,
        bytes: receipt.bytes,
        sha256: receipt.sha256,
        revision: receipt.revision,
        updated_at: receipt.updatedAt,
        updated_by: receipt.updatedBy,
      };
    } catch (err) {
      toFolioError(err);
    }
  }

  async readRawFile(
    actor: ActorContext,
    params: {
      case_id: string;
      filename: string;
      at_revision?: number;
    },
  ): Promise<
    | {
        case_id: string;
        filename: string;
        content_kind: "binary";
        mime_type: string;
        sha256: string;
        revision: number;
        bytes: number;
        created_at: string;
        updated_at: string;
        created_by: string;
        updated_by: string;
        stream: ReadableStream<Uint8Array>;
      }
    | {
        case_id: string;
        filename: string;
        content_kind: "text";
        mime_type: string;
        sha256: string;
        revision: number;
        bytes: number;
        created_at: string;
        updated_at: string;
        created_by: string;
        updated_by: string;
        bodyBuffer: Buffer;
      }
  > {
    if (typeof params.case_id !== "string" || params.case_id.length === 0) {
      throw new FolioError("INVALID_INPUT", "case_id is required");
    }
    const filename = validateFilename(params.filename);
    if (params.at_revision !== undefined && (!Number.isInteger(params.at_revision) || params.at_revision < 1)) {
      throw new FolioError("INVALID_INPUT", "at_revision must be an integer >= 1");
    }
    const resolved = await this.resolveCase(actor, params.case_id);
    if (!resolved) {
      throw new FolioError("NOT_FOUND", `Case '${params.case_id}' not found`);
    }

    // Try text read FIRST so text files & 404 probes NEVER depend on S3 BlobStore availability
    try {
      const text = await this.vellum.entries(resolved.kind).readFile(actor, resolved.entry.id, filename, {
        ...(params.at_revision !== undefined ? { atRevision: params.at_revision } : {}),
        maxLines: Number.MAX_SAFE_INTEGER,
        maxBytes: Number.MAX_SAFE_INTEGER,
      });
      const bodyBuffer = Buffer.from(text.body, "utf8");
      const sha256 = createHash("sha256").update(bodyBuffer).digest("hex");
      return {
        case_id: resolved.entry.id,
        filename: text.filename,
        content_kind: "text",
        mime_type: text.mimeType,
        sha256,
        revision: text.revision,
        bytes: bodyBuffer.byteLength,
        created_at: text.createdAt,
        updated_at: text.updatedAt,
        created_by: text.createdBy,
        updated_by: text.updatedBy,
        bodyBuffer,
      };
    } catch (err) {
      if (err instanceof VellumError && err.code === "BINARY_FILE") {
        try {
          const bin = await this.vellum.entries(resolved.kind).readBinaryFile(actor, resolved.entry.id, filename, {
            ...(params.at_revision !== undefined ? { atRevision: params.at_revision } : {}),
          });
          return {
            case_id: resolved.entry.id,
            filename: bin.filename,
            content_kind: "binary",
            mime_type: bin.mimeType,
            sha256: bin.sha256,
            revision: bin.revision,
            bytes: bin.bytes,
            created_at: bin.createdAt,
            updated_at: bin.updatedAt,
            created_by: bin.createdBy,
            updated_by: bin.updatedBy,
            stream: bin.stream,
          };
        } catch (binErr) {
          toFolioError(binErr);
        }
      }
      toFolioError(err);
    }
  }

  async createCase(
    actor: ActorContext,
    params: {
      title: string;
      kind?: CaseKind;
      description?: string;
      pinned?: boolean;
      metadata?: Record<string, unknown>;
      template?: string;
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
    const { initialFiles, rules, warnings } = scaffold(kind, title, params.template, params.index_body);

    for (let attempt = 0; attempt < 5; attempt++) {
      const id = generateCaseId(kind);
      try {
        const res = await this.vellum.entries(kind).createEntry(actor, {
          id,
          title,
          tags,
          meta: {
            description, pinned, metadata: params.metadata ?? {},
            ...(kind === "case" ? { file_rules: rules } : {}),
          },
          initialFiles,
        });
        return {
          ...toCaseDto(res.entry),
          ...(warnings.length > 0 ? { warnings } : {}),
        };
      } catch (err) {
        if (err instanceof VellumError && err.code === "REVISION_CONFLICT" && attempt < 4) {
          continue;
        }
        toFolioError(err);
      }
    }
    throw new FolioError("INVALID_INPUT", "Failed to allocate unique case id");
  }

  async updateCase(
    actor: ActorContext,
    params: {
      case_id: string;
      expected_revision: number;
      title?: string;
      description?: string;
      pinned?: boolean;
      metadata_patch?: Record<string, unknown>;
      metadata?: Record<string, unknown>;
      archived?: boolean;
      tags?: string[];
    },
  ) {
    assertWriteScope(actor);
    if (!Number.isInteger(params.expected_revision) || params.expected_revision < 1) {
      throw new FolioError("INVALID_INPUT", "expected_revision must be an integer >= 1");
    }
    if (params.pinned !== undefined && typeof params.pinned !== "boolean") {
      throw new FolioError("INVALID_INPUT", "pinned must be a boolean");
    }
    if (params.archived !== undefined && typeof params.archived !== "boolean") {
      throw new FolioError("INVALID_INPUT", "archived must be a boolean");
    }

    const nextTitle = params.title === undefined ? undefined : validateTitle(params.title);
    const nextDescription = params.description === undefined ? undefined : validateDescription(params.description);
    const nextTags = params.tags === undefined ? undefined : normalizeTags(params.tags);

    const resolved = await this.resolveCase(actor, params.case_id);
    if (!resolved) {
      throw new FolioError("NOT_FOUND", `Case '${params.case_id}' not found`);
    }

    const metaMerge: Record<string, unknown> = {};
    if (params.metadata_patch !== undefined) {
      if (params.metadata !== undefined) {
        throw new FolioError("INVALID_INPUT", "Use either metadata_patch or metadata");
      }
      // Bind the patch to the snapshot we read. Vellum checks again at commit.
      if (params.expected_revision !== resolved.entry.revision) {
        throw new FolioError("REVISION_CONFLICT", "Case revision mismatch", {
          current_revision: resolved.entry.revision,
        });
      }
      metaMerge["metadata"] = mergeMetadata(resolved.entry.meta?.["metadata"], params.metadata_patch);
    }
    if (params.metadata !== undefined) metaMerge["metadata"] = params.metadata;
    if (nextDescription !== undefined) metaMerge["description"] = nextDescription;
    if (params.pinned !== undefined) metaMerge["pinned"] = params.pinned;

    try {
      const updated = await this.vellum.entries(resolved.kind).updateEntry(actor, resolved.entry.id, {
        expectedRevision: params.expected_revision,
        ...(nextTitle !== undefined ? { title: nextTitle } : {}),
        ...(nextTags !== undefined ? { tags: nextTags } : {}),
        ...(params.archived !== undefined ? { archived: params.archived } : {}),
        ...(Object.keys(metaMerge).length > 0 ? { metaMerge } : {}),
      });
      const dto = toCaseDto(updated);
      return {
        id: dto.id,
        kind: dto.kind,
        title: dto.title,
        description: dto.description,
        pinned: dto.pinned,
        metadata: dto.metadata,
        archived: dto.archived,
        tags: dto.tags,
        revision: dto.revision,
        updated_at: dto.updated_at,
        updated_by: dto.updated_by,
      };
    } catch (err) {
      toFolioError(err);
    }
  }

  async writeDoc(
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
    const validated = validateFileBody(params.body);

    const resolved = await this.resolveCase(actor, params.case_id);
    if (!resolved) {
      throw new FolioError("NOT_FOUND", `Case '${params.case_id}' not found`);
    }
    const rule = assertFileOperation(resolved.entry, filename, "text");
    if (resolved.kind === "memory" && filename !== INDEX_FILENAME) {
      throw new FolioError(
        "INVALID_INPUT",
        `Memory card '${resolved.entry.id}' is a single-file record and only allows '${INDEX_FILENAME}'`,
      );
    }

    if (params.expected_revision !== undefined) {
      if (!Number.isInteger(params.expected_revision)) {
        throw new FolioError("INVALID_INPUT", "expected_revision must be an integer");
      }
      if (params.expected_revision < 1) {
        const cur = await this.vellum.entries(resolved.kind).getFileMeta(actor, resolved.entry.id, filename);
        if (cur) {
          throw new FolioError(
            "REVISION_CONFLICT",
            `File '${filename}' revision mismatch: expected ${params.expected_revision}, current is ${cur.revision}`,
            { current_revision: cur.revision },
          );
        }
        throw new FolioError(
          "NOT_FOUND",
          `File '${resolved.entry.id}/${filename}' does not exist to update at revision ${params.expected_revision}`,
        );
      }
    }

    try {
      const receipt = await this.vellum.entries(resolved.kind).writeFile(actor, resolved.entry.id, filename, {
        body: validated.body,
        ...(params.expected_revision !== undefined ? { expectedRevision: params.expected_revision } : {}),
      });
      const warnings: FolioWarning[] = rule === "protected" ? checkIndexSizeWarning(filename, receipt.bytes) : [];
      return {
        case_id: resolved.entry.id,
        filename,
        revision: receipt.revision,
        lines: receipt.lines,
        bytes: receipt.bytes,
        updated_at: receipt.updatedAt,
        updated_by: receipt.updatedBy,
        ...(warnings.length > 0 ? { warnings } : {}),
      };
    } catch (err) {
      toFolioError(err);
    }
  }

  async editDoc(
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
    if (!Number.isInteger(params.expected_revision) || params.expected_revision < 1) {
      throw new FolioError("INVALID_INPUT", "expected_revision must be an integer >= 1");
    }

    const resolved = await this.resolveCase(actor, params.case_id);
    if (!resolved) {
      throw new FolioError("NOT_FOUND", `Case '${params.case_id}' not found`);
    }
    const rule = assertFileOperation(resolved.entry, filename, "text");
    if (resolved.kind === "memory" && filename !== INDEX_FILENAME) {
      throw new FolioError(
        "INVALID_INPUT",
        `Memory card '${resolved.entry.id}' is a single-file record and only allows '${INDEX_FILENAME}'`,
      );
    }

    try {
      const receipt = await this.vellum.entries(resolved.kind).editFile(actor, resolved.entry.id, filename, {
        expectedRevision: params.expected_revision,
        edits: params.edits,
      });
      const warnings = rule === "protected" ? checkIndexSizeWarning(filename, receipt.bytes) : [];
      return {
        case_id: resolved.entry.id,
        filename,
        revision: receipt.revision,
        lines: receipt.lines,
        bytes: receipt.bytes,
        updated_at: receipt.updatedAt,
        updated_by: receipt.updatedBy,
        ...(warnings.length > 0 ? { warnings } : {}),
      };
    } catch (err) {
      toFolioError(err);
    }
  }

  async deleteDoc(
    actor: ActorContext,
    params: { case_id: string; filename: string; expected_revision: number },
  ) {
    assertWriteScope(actor);
    const filename = validateFilename(params.filename);
    if (!Number.isInteger(params.expected_revision) || params.expected_revision < 1) {
      throw new FolioError("INVALID_INPUT", "expected_revision must be an integer >= 1");
    }

    const resolved = await this.resolveCase(actor, params.case_id);
    if (!resolved) {
      throw new FolioError("NOT_FOUND", `Case '${params.case_id}' not found`);
    }
    assertFileOperation(resolved.entry, filename, "delete");
    if (resolved.kind === "memory" && filename !== INDEX_FILENAME) {
      throw new FolioError(
        "INVALID_INPUT",
        `Memory card '${resolved.entry.id}' is a single-file record and only allows '${INDEX_FILENAME}'`,
      );
    }

    try {
      await this.vellum.entries(resolved.kind).deleteFile(actor, resolved.entry.id, filename, {
        expectedRevision: params.expected_revision,
      });
      return { case_id: resolved.entry.id, filename, deleted: true, updated_at: new Date().toISOString() };
    } catch (err) {
      toFolioError(err);
    }
  }

  async addGoldenOrder(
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

    const resolved = await this.resolveCase(actor, params.case_id);
    if (!resolved) {
      throw new FolioError("NOT_FOUND", `Case '${params.case_id}' not found`);
    }
    assertFileOperation(resolved.entry, GOLDEN_ORDER_FILENAME, "append");
    let needsHeader = false;
    try {
      const appended = await this.vellum.entries(resolved.kind).appendFile(actor, resolved.entry.id, GOLDEN_ORDER_FILENAME, {
        validate: (currentBody) => {
          needsHeader = currentBody.trim().length === 0;
          if (supersedes) {
            const existingEntries = parseEntryNumbers(currentBody);
            for (const n of supersedes) {
              if (!existingEntries.has(n)) {
                throw new FolioError("SUPERSEDES_NOT_FOUND", `Golden Order entry #${n} does not exist`);
              }
            }
          }
        },
        format: (seq, now) => {
          const block = renderGoldenOrderEntry(seq, formatEntryDate(now), {
            title,
            quote,
            source,
            points,
            supersedes,
          }).trimEnd();
          return needsHeader ? `# Golden Order\n\n${block}` : block;
        },
      });
      return {
        case_id: resolved.entry.id,
        filename: GOLDEN_ORDER_FILENAME,
        entry: appended.seq,
        revision: appended.receipt.revision,
        lines: appended.receipt.lines,
        bytes: appended.receipt.bytes,
        updated_at: appended.receipt.updatedAt,
      };
    } catch (err) {
      toFolioError(err);
    }
  }

  async appendHistory(
    actor: ActorContext,
    params: { case_id: string; title: string; body: string },
  ) {
    assertWriteScope(actor);
    const title = validateSingleLine("title", params.title);
    const entryBody = validateNonEmptyText("body", params.body);

    const resolved = await this.resolveCase(actor, params.case_id);
    if (!resolved) {
      throw new FolioError("NOT_FOUND", `Case '${params.case_id}' not found`);
    }
    assertFileOperation(resolved.entry, HISTORY_FILENAME, "append");
    let needsHeader = false;
    try {
      const appended = await this.vellum.entries(resolved.kind).appendFile(actor, resolved.entry.id, HISTORY_FILENAME, {
        validate: (currentBody) => {
          needsHeader = currentBody.trim().length === 0;
        },
        format: (seq, now) => {
          const block = renderHistoryEntry(seq, formatEntryDate(now), {
            title,
            body: entryBody,
          }).trimEnd();
          return needsHeader ? `# History\n\n${block}` : block;
        },
      });
      return {
        case_id: resolved.entry.id,
        filename: HISTORY_FILENAME,
        entry: appended.seq,
        revision: appended.receipt.revision,
        lines: appended.receipt.lines,
        bytes: appended.receipt.bytes,
        updated_at: appended.receipt.updatedAt,
      };
    } catch (err) {
      toFolioError(err);
    }
  }
}
