import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import type { FolioStore } from "../store/interface.js";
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

function importFolderRecord(
  store: FolioStore,
  folder: DocstoreExportFolder,
  dryRun: boolean,
  report: MigrationReport,
): boolean {
  const tenant = folder.tenant || "personal";
  if (store.getCase(tenant, folder.id)) {
    report.cases_skipped += 1;
    return false;
  }

  const archived = folder.status === "archived" || folder.status === "completed";
  const tags = normalizeTags(folder.tags ?? []);
  const caseRev = Math.max(1, Number.isInteger(folder.revision) ? folder.revision! : 1);
  const createdBy = folder.created_by || "migration";
  const updatedBy = folder.updated_by || createdBy;
  const createdAt = normalizeMigratedIso(folder.created_at);
  const updatedAt = normalizeMigratedIso(folder.updated_at, createdAt);
  const indexBody = folder.body ?? "";
  const indexBytes = utf8Bytes(indexBody);

  if (indexBytes > 8192) {
    report.warnings.push(`Case ${folder.id} index.md is ${indexBytes} bytes (> 8192); imported intact.`);
  }

  if (!dryRun) {
    store.insertCase({
      id: folder.id,
      tenant,
      kind: "case",
      title: folder.title || folder.id,
      description: "",
      pinned: false,
      archived,
      tags,
      revision: caseRev,
      created_at: createdAt,
      updated_at: updatedAt,
      created_by: createdBy,
      updated_by: updatedBy,
    });

    store.upsertFileAndSnapshot(
      {
        tenant,
        case_id: folder.id,
        filename: INDEX_FILENAME,
        body: indexBody,
        revision: caseRev,
        lines: countLines(indexBody),
        bytes: indexBytes,
        deleted: false,
        next_entry_no: 1,
        created_at: createdAt,
        updated_at: updatedAt,
        created_by: createdBy,
        updated_by: updatedBy,
      },
      { skipFts: true, overwriteCreateMeta: true },
    );

    // Pre-scaffold empty ledgers; will be overwritten (including created_at/created_by) if source docs contain them
    for (const ledger of [GOLDEN_ORDER_FILENAME, HISTORY_FILENAME]) {
      store.upsertFileAndSnapshot(
        {
          tenant,
          case_id: folder.id,
          filename: ledger,
          body: "",
          revision: 1,
          lines: 0,
          bytes: 0,
          deleted: false,
          next_entry_no: 1,
          created_at: createdAt,
          updated_at: updatedAt,
          created_by: createdBy,
          updated_by: updatedBy,
        },
        { skipFts: true, overwriteCreateMeta: true },
      );
    }
  }

  report.cases_imported += 1;
  report.files_imported += 3; // index.md + golden-order.md + history.md
  return true;
}

export function migrateDocstoreExport(
  store: FolioStore,
  payload: DocstoreExportPayload,
  opts: { dryRun?: boolean } = {},
): MigrationReport {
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

  const execute = () => {
    for (const folder of payload.folders) {
      const tenant = folder.tenant || "personal";
      const caseKey = `${tenant}\0${folder.id}`;
      if (seenCases.has(caseKey)) {
        report.cases_skipped += 1;
        continue;
      }
      const imported = importFolderRecord(store, folder, dryRun, report);
      if (!imported) continue;
      seenCases.add(caseKey);

      const caseDocs = docsByCase.get(caseKey) ?? [];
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

      const createdBy = folder.created_by || "migration";
      const updatedBy = folder.updated_by || createdBy;

      for (const { filename, doc } of resolvedDocs) {
        const body = doc.body ?? "";
        const isLedger = filename === GOLDEN_ORDER_FILENAME || filename === HISTORY_FILENAME;
        const nextEntry = isLedger ? parseMaxEntryNumber(body) + 1 : 1;
        const rev = Math.max(1, Number.isInteger(doc.revision) ? doc.revision! : 1);

        if (!dryRun) {
          const folderCreatedAt = normalizeMigratedIso(folder.created_at);
          const folderUpdatedAt = normalizeMigratedIso(folder.updated_at, folderCreatedAt);
          store.upsertFileAndSnapshot(
            {
              tenant,
              case_id: folder.id,
              filename,
              body,
              revision: rev,
              lines: countLines(body),
              bytes: utf8Bytes(body),
              deleted: false,
              next_entry_no: nextEntry,
              created_at: normalizeMigratedIso(doc.created_at, folderCreatedAt),
              updated_at: normalizeMigratedIso(doc.updated_at, folderUpdatedAt),
              created_by: doc.created_by || createdBy,
              updated_by: doc.updated_by || updatedBy,
            },
            { skipFts: true, overwriteCreateMeta: true },
          );
        }
        if (!isLedger) {
          report.files_imported += 1;
        }
      }
    }
  };

  if (dryRun) {
    execute();
  } else {
    store.withWriteTx(() => {
      execute();
      if (report.cases_imported > 0) {
        store.rebuildSearchIndex();
      }
    });
  }

  return report;
}

/**
 * Streaming NDJSON migrator (O(1) memory per record; handles multi-GB production exports).
 * Runs inside ONE single atomic SQLite write transaction (Pass 1 + Pass 2 + FTS5 rebuild) so any
 * interruption, error, or crash rolls back cleanly with zero half-populated Cases:
 *   Pass 1: Import folders and pre-collect clean flat filenames per case for collision-free flattening.
 *   Pass 2: Stream docs one by one directly into SQLite, then rebuild external-content FTS5 in pure SQL.
 */
export async function migrateDocstoreNdjsonFile(
  store: FolioStore,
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

  const importedCases = new Map<string, { created_at: string; updated_at: string; created_by: string; updated_by: string }>();
  const reservedFlatByCase = new Map<string, Set<string>>();
  const writtenByCase = new Map<string, Set<string>>();

  const executeAll = async () => {
    // Pass 1: import folders + record clean flat filenames
    const rl1 = createInterface({ input: createReadStream(filePath, "utf8"), crlfDelay: Infinity });
    for await (const line of rl1) {
      if (!line.trim()) continue;
      const rec = JSON.parse(line) as ({ kind: "folder" } & DocstoreExportFolder) | ({ kind: "doc" } & DocstoreExportDoc);
      if (rec.kind === "folder") {
        const tenant = rec.tenant || "personal";
        const key = `${tenant}\0${rec.id}`;
        if (importedCases.has(key)) {
          report.cases_skipped += 1;
          continue;
        }
        if (importFolderRecord(store, rec, dryRun, report)) {
          const createdAt = normalizeMigratedIso(rec.created_at);
          const updatedAt = normalizeMigratedIso(rec.updated_at, createdAt);
          importedCases.set(key, {
            created_at: createdAt,
            updated_at: updatedAt,
            created_by: rec.created_by || "migration",
            updated_by: rec.updated_by || rec.created_by || "migration",
          });
          if (!reservedFlatByCase.has(key)) {
            reservedFlatByCase.set(key, new Set<string>([INDEX_FILENAME]));
          }
          writtenByCase.set(key, new Set<string>([INDEX_FILENAME]));
        }
      } else if (rec.kind === "doc") {
        const key = `${rec.tenant || "personal"}\0${rec.folder_id}`;
        if (isCleanFlatDocTitle(rec.title)) {
          let s = reservedFlatByCase.get(key);
          if (!s) {
            s = new Set<string>([INDEX_FILENAME]);
            reservedFlatByCase.set(key, s);
          }
          s.add(rec.title);
        }
      }
    }

    // Pass 2: stream docs into imported cases
    const rl2 = createInterface({ input: createReadStream(filePath, "utf8"), crlfDelay: Infinity });
    for await (const line of rl2) {
      if (!line.trim()) continue;
      const rec = JSON.parse(line) as { kind: string } & DocstoreExportDoc;
      if (rec.kind !== "doc") continue;

      const tenant = rec.tenant || "personal";
      const key = `${tenant}\0${rec.folder_id}`;
      const meta = importedCases.get(key);
      if (!meta) continue; // orphan doc or skipped existing case

      const reserved = reservedFlatByCase.get(key)!;
      const written = writtenByCase.get(key)!;

      let filename: string;
      if (isCleanFlatDocTitle(rec.title) && !written.has(rec.title)) {
        filename = rec.title;
        written.add(filename);
      } else {
        const flattened = sanitizeFlatSegment(rec.title || "unnamed.md");
        filename = disambiguateFilename(flattened, reserved);
        reserved.add(filename);
        written.add(filename);
        report.path_mappings.push({ case_id: rec.folder_id, old_path: rec.title, new_filename: filename });
      }

      const body = rec.body ?? "";
      const isLedger = filename === GOLDEN_ORDER_FILENAME || filename === HISTORY_FILENAME;
      const nextEntry = isLedger ? parseMaxEntryNumber(body) + 1 : 1;
      const rev = Math.max(1, Number.isInteger(rec.revision) ? rec.revision! : 1);
      if (!dryRun) {
        store.upsertFileAndSnapshot(
          {
            tenant,
            case_id: rec.folder_id,
            filename,
            body,
            revision: rev,
            lines: countLines(body),
            bytes: utf8Bytes(body),
            deleted: false,
            next_entry_no: nextEntry,
            created_at: normalizeMigratedIso(rec.created_at, meta.created_at),
            updated_at: normalizeMigratedIso(rec.updated_at, meta.updated_at),
            created_by: rec.created_by || meta.created_by,
            updated_by: rec.updated_by || meta.updated_by,
          },
          { skipFts: true, overwriteCreateMeta: true },
        );
      }
      if (!isLedger) {
        report.files_imported += 1;
      }
    }

    if (!dryRun && report.cases_imported > 0) {
      store.rebuildSearchIndex();
    }
  };

  if (dryRun) {
    await executeAll();
  } else {
    await store.withWriteTxAsync(executeAll);
  }

  return report;
}
