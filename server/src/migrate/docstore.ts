import { importedPolicy } from "./templates.js";
import { closeSync, createReadStream, openSync, readSync } from "node:fs";
import { createInterface } from "node:readline";
import type { ExportEntryRow, ExportFileRow, Vellum } from "@dandi007/vellum";
import { CASE_NAMESPACE } from "../storage.js";
import { FolioError } from "../types.js";
import {
  countLines,
  GOLDEN_ORDER_FILENAME,
  HISTORY_FILENAME,
  INDEX_FILENAME,
  normalizeTags,
  parseMaxEntryNumber,
  utf8Bytes,
} from "../validation.js";

export interface DocstoreExportFolder {
  id: string;
  tenant: string;
  title: string;
  status: "active" | "paused" | "completed" | "archived";
  tags?: string[];
  revision?: number;
  created_at: string;
  updated_at: string;
  created_by?: string;
  updated_by?: string;
  body?: string;
}

export interface DocstoreExportDoc {
  folder_id: string;
  tenant: string;
  title: string;
  revision?: number;
  created_at: string;
  updated_at: string;
  created_by?: string;
  updated_by?: string;
  body?: string;
}

export interface DocstoreExportPayload {
  schema?: string;
  folders: DocstoreExportFolder[];
  docs: DocstoreExportDoc[];
}

export interface PathMapping {
  case_id: string;
  old_path: string;
  new_filename: string;
}

export interface MigrationReport {
  dry_run: boolean;
  cases_imported: number;
  cases_skipped: number;
  files_imported: number;
  path_mappings: PathMapping[];
  warnings: string[];
}

interface ByteSlice {
  offset: number;
  length: number;
}

function normalizeMigratedIso(raw: string | undefined, fallback = "1970-01-01T00:00:00.000Z"): string {
  if (raw === undefined || raw === null || raw === "") return fallback;
  if (typeof raw !== "string") {
    throw new FolioError("INVALID_INPUT", `Invalid migration timestamp type: ${typeof raw}`);
  }
  const ms = Date.parse(raw);
  if (Number.isNaN(ms)) {
    throw new FolioError("INVALID_INPUT", `Invalid migration timestamp '${raw}'`);
  }
  return new Date(ms).toISOString();
}

function normalizeActor(raw: string | undefined, fallback = "migration"): string {
  const s = (raw ?? "").trim();
  return /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/.test(s) ? s : fallback;
}

function isCleanFlatDocTitle(title: string): boolean {
  return (
    title.length > 0 &&
    title.length <= 255 &&
    utf8Bytes(title) <= 255 &&
    title !== "." &&
    title !== ".." &&
    !title.includes("/") &&
    !title.includes("\\") &&
    !/[\x00-\x1f\x7f]/.test(title) &&
    title !== INDEX_FILENAME
  );
}

function sanitizeFlatSegment(raw: string): string {
  return raw
    .replaceAll("/", "__")
    .replaceAll("\\", "_")
    .replace(/[\x00-\x1f\x7f]/g, "_");
}

function trimToMaxUtf8Bytes(s: string, maxBytes: number): string {
  if (utf8Bytes(s) <= maxBytes) return s;
  const buf = Buffer.from(s, "utf8");
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  return buf.subarray(0, end).toString("utf8");
}

function disambiguateFilename(base: string, used: Set<string>): string {
  const safeBase = trimToMaxUtf8Bytes(base, 255);
  if (!used.has(safeBase) && safeBase !== "." && safeBase !== ".." && safeBase.length > 0) {
    return safeBase;
  }
  const dotIdx = safeBase.lastIndexOf(".");
  const hasExt = dotIdx > 0 && dotIdx < safeBase.length - 1;
  const stem = hasExt ? safeBase.slice(0, dotIdx) : safeBase;
  const ext = hasExt ? safeBase.slice(dotIdx) : "";

  for (let n = 2; n < 10_000; n++) {
    const suffix = `__dup${n}${ext}`;
    const maxStemBytes = Math.max(1, 255 - utf8Bytes(suffix));
    const candidate = `${trimToMaxUtf8Bytes(stem, maxStemBytes)}${suffix}`;
    if (!used.has(candidate)) {
      return candidate;
    }
  }
  throw new FolioError("INVALID_INPUT", `Could not allocate unique flat filename for '${base}'`);
}

function makeFileRow(params: {
  filename: string;
  body: string;
  revision: number;
  nextSeq: number;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  updatedBy: string;
}): ExportFileRow {
  const lines = countLines(params.body);
  const bytes = utf8Bytes(params.body);
  return {
    filename: params.filename,
    body: params.body,
    revision: params.revision,
    lines,
    bytes,
    nextSeq: params.nextSeq,
    deletedAt: null,
    createdAt: params.createdAt,
    updatedAt: params.updatedAt,
    createdBy: params.createdBy,
    updatedBy: params.updatedBy,
    snapshots: [
      {
        revision: params.revision,
        body: params.body,
        lines,
        bytes,
        createdAt: params.createdAt,
        updatedAt: params.updatedAt,
        createdBy: params.createdBy,
        updatedBy: params.updatedBy,
      },
    ],
  };
}

function buildEntryRow(
  folder: DocstoreExportFolder,
  caseDocs: DocstoreExportDoc[],
  report: MigrationReport,
): ExportEntryRow {
  const tenant = folder.tenant || "personal";
  const archived = folder.status === "archived" || folder.status === "completed";
  const tags = normalizeTags(folder.tags ?? []);
  const caseRev = Math.max(1, Number.isInteger(folder.revision) ? folder.revision! : 1);
  const createdBy = normalizeActor(folder.created_by, "migration");
  const updatedBy = normalizeActor(folder.updated_by, createdBy);
  const createdAt = normalizeMigratedIso(folder.created_at);
  const updatedAt = normalizeMigratedIso(folder.updated_at, createdAt);
  const indexBody = folder.body ?? "";
  const indexBytes = utf8Bytes(indexBody);

  if (indexBytes > 8192) {
    report.warnings.push(`Case ${folder.id} index.md is ${indexBytes} bytes (> 8192); imported intact.`);
  }

  const fileMap = new Map<string, ExportFileRow>();
  fileMap.set(
    INDEX_FILENAME,
    makeFileRow({
      filename: INDEX_FILENAME,
      body: indexBody,
      revision: caseRev,
      nextSeq: 1,
      createdAt,
      updatedAt,
      createdBy,
      updatedBy,
    }),
  );
  for (const ledger of [GOLDEN_ORDER_FILENAME, HISTORY_FILENAME]) {
    fileMap.set(
      ledger,
      makeFileRow({
        filename: ledger,
        body: "",
        revision: 1,
        nextSeq: 1,
        createdAt,
        updatedAt,
        createdBy,
        updatedBy,
      }),
    );
  }
  report.cases_imported += 1;
  report.files_imported += 3;

  const usedNames = new Set<string>([INDEX_FILENAME]);
  const flatDocs: DocstoreExportDoc[] = [];
  const collisionDocs: DocstoreExportDoc[] = [];

  for (const doc of caseDocs) {
    if (isCleanFlatDocTitle(doc.title) && !usedNames.has(doc.title)) {
      flatDocs.push(doc);
      usedNames.add(doc.title);
    } else {
      collisionDocs.push(doc);
    }
  }

  const resolvedDocs: Array<{ filename: string; doc: DocstoreExportDoc }> = [];
  for (const doc of flatDocs) resolvedDocs.push({ filename: doc.title, doc });
  for (const doc of collisionDocs) {
    const flattened = sanitizeFlatSegment(doc.title || "unnamed.md");
    const finalName = disambiguateFilename(flattened, usedNames);
    usedNames.add(finalName);
    report.path_mappings.push({ case_id: folder.id, old_path: doc.title, new_filename: finalName });
    resolvedDocs.push({ filename: finalName, doc });
  }

  for (const { filename, doc } of resolvedDocs) {
    const body = doc.body ?? "";
    const isLedger = filename === GOLDEN_ORDER_FILENAME || filename === HISTORY_FILENAME;
    const nextSeq = isLedger ? parseMaxEntryNumber(body) + 1 : 1;
    const rev = Math.max(1, Number.isInteger(doc.revision) ? doc.revision! : 1);
    fileMap.set(
      filename,
      makeFileRow({
        filename,
        body,
        revision: rev,
        nextSeq,
        createdAt: normalizeMigratedIso(doc.created_at, createdAt),
        updatedAt: normalizeMigratedIso(doc.updated_at, updatedAt),
        createdBy: normalizeActor(doc.created_by, createdBy),
        updatedBy: normalizeActor(doc.updated_by, updatedBy),
      }),
    );
    if (!isLedger) {
      report.files_imported += 1;
    }
  }

  return {
    kind: "entry",
    tenant,
    namespace: CASE_NAMESPACE,
    id: folder.id,
    title: folder.title || folder.id,
    archived,
    tags,
    meta: { ...importedPolicy(CASE_NAMESPACE), description: "", pinned: false },
    revision: caseRev,
    deletedAt: null,
    createdAt,
    updatedAt,
    createdBy,
    updatedBy,
    files: [...fileMap.values()],
  };
}

export async function migrateDocstoreExport(
  vellum: Vellum,
  payload: DocstoreExportPayload,
  opts: { dryRun?: boolean } = {},
): Promise<MigrationReport> {
  if (!payload || !Array.isArray(payload.folders) || !Array.isArray(payload.docs)) {
    throw new FolioError("INVALID_INPUT", "Invalid docstore export JSON: expected { folders: [], docs: [] }");
  }

  const dryRun = Boolean(opts.dryRun);
  const report: MigrationReport = {
    dry_run: dryRun,
    cases_imported: 0,
    cases_skipped: 0,
    files_imported: 0,
    path_mappings: [],
    warnings: [],
  };

  const docsByCase = new Map<string, DocstoreExportDoc[]>();
  for (const doc of payload.docs) {
    const key = `${doc.tenant || "personal"}\0${doc.folder_id}`;
    const arr = docsByCase.get(key) ?? [];
    arr.push(doc);
    docsByCase.set(key, arr);
  }

  const seenCases = new Set<string>();
  const rows: ExportEntryRow[] = [];

  for (const folder of payload.folders) {
    const tenant = folder.tenant || "personal";
    const key = `${tenant}\0${folder.id}`;
    if (seenCases.has(key)) {
      report.cases_skipped += 1;
      continue;
    }
    const existing = await vellum.entries(CASE_NAMESPACE).getEntry(
      { tenant, actor: "migration", scope: "read" },
      folder.id,
      { includeDeleted: true },
    );
    if (existing) {
      report.cases_skipped += 1;
      continue;
    }
    seenCases.add(key);
    rows.push(buildEntryRow(folder, docsByCase.get(key) ?? [], report));
  }

  if (!dryRun && rows.length > 0) {
    await vellum.importRows(rows, { skipExisting: true });
  }

  return report;
}

/**
 * Indexes byte offsets of `kind="doc"` lines per `(tenant, folder_id)` without retaining bodies in RAM.
 */
async function indexDocstoreNdjsonDocs(filePath: string): Promise<Map<string, ByteSlice[]>> {
  const docsByCase = new Map<string, ByteSlice[]>();
  let offset = 0;
  let leftover = Buffer.alloc(0);

  const processLine = (lineBuf: Buffer, lineOffset: number) => {
    const trimmed = lineBuf.toString("utf8").trim();
    if (!trimmed) return;
    const rec = JSON.parse(trimmed) as { kind?: string; tenant?: string; folder_id?: string };
    if (rec.kind === "doc" && rec.folder_id) {
      const key = `${rec.tenant || "personal"}\0${rec.folder_id}`;
      const list = docsByCase.get(key) ?? [];
      list.push({ offset: lineOffset, length: lineBuf.length });
      docsByCase.set(key, list);
    }
  };

  for await (const chunk of createReadStream(filePath)) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    const combined = leftover.length > 0 ? Buffer.concat([leftover, buf]) : buf;
    let start = 0;
    let nlIdx = combined.indexOf(0x0a, start);
    while (nlIdx !== -1) {
      processLine(combined.subarray(start, nlIdx), offset);
      offset += nlIdx - start + 1;
      start = nlIdx + 1;
      nlIdx = combined.indexOf(0x0a, start);
    }
    leftover = start < combined.length ? Buffer.from(combined.subarray(start)) : Buffer.alloc(0);
  }
  if (leftover.length > 0) {
    processLine(leftover, offset);
  }
  return docsByCase;
}

function readSlices<T>(fd: number, slices: ByteSlice[] | undefined): T[] {
  if (!slices || slices.length === 0) return [];
  const out: T[] = [];
  for (const s of slices) {
    const buf = Buffer.alloc(s.length);
    const n = readSync(fd, buf, 0, s.length, s.offset);
    if (n > 0) {
      out.push(JSON.parse(buf.subarray(0, n).toString("utf8").trim()) as T);
    }
  }
  return out;
}

/**
 * Streaming O(single-case) NDJSON migrator: indexes only byte offsets for `doc` lines in pass 1,
 * then streams one `folder` + its attached `doc` slices at a time directly into `vellum.importRows()`.
 */
export async function migrateDocstoreNdjsonFile(
  vellum: Vellum,
  filePath: string,
  opts: { dryRun?: boolean } = {},
): Promise<MigrationReport> {
  const dryRun = Boolean(opts.dryRun);
  const report: MigrationReport = {
    dry_run: dryRun,
    cases_imported: 0,
    cases_skipped: 0,
    files_imported: 0,
    path_mappings: [],
    warnings: [],
  };

  const docIndex = await indexDocstoreNdjsonDocs(filePath);
  const fd = openSync(filePath, "r");

  async function* streamRows(): AsyncIterable<ExportEntryRow> {
    const seenCases = new Set<string>();
    const rl = createInterface({ input: createReadStream(filePath, "utf8"), crlfDelay: Infinity });
    for await (const line of rl) {
      if (!line.trim()) continue;
      const rec = JSON.parse(line) as { kind?: string } & DocstoreExportFolder;
      if (rec.kind !== "folder") continue;

      const tenant = rec.tenant || "personal";
      const key = `${tenant}\0${rec.id}`;
      if (seenCases.has(key)) {
        report.cases_skipped += 1;
        continue;
      }
      const existing = await vellum.entries(CASE_NAMESPACE).getEntry(
        { tenant, actor: "migration", scope: "read" },
        rec.id,
        { includeDeleted: true },
      );
      if (existing) {
        report.cases_skipped += 1;
        continue;
      }
      seenCases.add(key);
      const caseDocs = readSlices<DocstoreExportDoc>(fd, docIndex.get(key));
      yield buildEntryRow(rec, caseDocs, report);
    }
  }

  try {
    await vellum.importRows(streamRows(), { dryRun, skipExisting: true });
  } finally {
    closeSync(fd);
  }

  return report;
}
