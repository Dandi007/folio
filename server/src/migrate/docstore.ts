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

function sanitizeFlatSegment(raw: string): string {
  return raw
    .replaceAll("/", "__")
    .replaceAll("\\", "_")
    .replace(/[\x00-\x1f\x7f]/g, "_");
}

function disambiguateFilename(base: string, used: Set<string>): string {
  if (!used.has(base) && base !== "." && base !== ".." && base.length > 0 && base.length <= 255) {
    return base;
  }
  const dotIdx = base.lastIndexOf(".");
  const hasExt = dotIdx > 0 && dotIdx < base.length - 1;
  const stem = hasExt ? base.slice(0, dotIdx) : base;
  const ext = hasExt ? base.slice(dotIdx) : "";

  for (let n = 2; n < 10_000; n++) {
    const suffix = `__dup${n}${ext}`;
    const maxStem = Math.max(1, 255 - suffix.length);
    const candidate = `${stem.slice(0, maxStem)}${suffix}`;
    if (!used.has(candidate)) {
      return candidate;
    }
  }
  throw new FolioError("INVALID_INPUT", `Could not allocate unique flat filename for '${base}'`);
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

  // Group docs by (tenant, folder_id)
  const docsByCase = new Map<string, DocstoreExportDoc[]>();
  for (const doc of payload.docs) {
    const key = `${doc.tenant}\0${doc.folder_id}`;
    const arr = docsByCase.get(key) ?? [];
    arr.push(doc);
    docsByCase.set(key, arr);
  }

  const execute = () => {
    for (const folder of payload.folders) {
      const tenant = folder.tenant || "personal";
      const existing = store.getCase(tenant, folder.id);
      if (existing) {
        report.cases_skipped += 1;
        continue;
      }

      const archived = folder.status === "archived" || folder.status === "completed";
      const tags = normalizeTags(folder.tags ?? []);
      const caseRev = Math.max(1, Number.isInteger(folder.revision) ? folder.revision! : 1);
      const createdBy = folder.created_by || "migration";
      const updatedBy = folder.updated_by || createdBy;

      const caseDocs = docsByCase.get(`${tenant}\0${folder.id}`) ?? [];

      // Reserve existing flat filenames first so nested path flattening never collides with them.
      const usedNames = new Set<string>([INDEX_FILENAME]);
      const flatDocs: DocstoreExportDoc[] = [];
      const nestedDocs: DocstoreExportDoc[] = [];

      for (const doc of caseDocs) {
        if (!doc.title.includes("/") && !doc.title.includes("\\") && !/[\x00-\x1f\x7f]/.test(doc.title)) {
          flatDocs.push(doc);
          usedNames.add(doc.title);
        } else {
          nestedDocs.push(doc);
        }
      }

      const resolvedDocs: Array<{ filename: string; doc: DocstoreExportDoc }> = [];
      for (const doc of flatDocs) {
        resolvedDocs.push({ filename: doc.title, doc });
      }
      for (const doc of nestedDocs) {
        const flattened = sanitizeFlatSegment(doc.title);
        const finalName = disambiguateFilename(flattened, usedNames);
        usedNames.add(finalName);
        report.path_mappings.push({
          case_id: folder.id,
          old_path: doc.title,
          new_filename: finalName,
        });
        resolvedDocs.push({ filename: finalName, doc });
      }

      const indexBody = folder.body ?? "";
      const indexBytes = utf8Bytes(indexBody);
      if (indexBytes > 8192) {
        report.warnings.push(`Case ${folder.id} index.md is ${indexBytes} bytes (> 8192); imported intact.`);
      }

      if (!dryRun) {
        store.insertCase({
          id: folder.id,
          tenant,
          title: folder.title,
          archived,
          tags,
          revision: caseRev,
          created_at: folder.created_at,
          updated_at: folder.updated_at,
          created_by: createdBy,
          updated_by: updatedBy,
        });

        store.upsertFileAndSnapshot({
          tenant,
          case_id: folder.id,
          filename: INDEX_FILENAME,
          body: indexBody,
          revision: caseRev,
          lines: countLines(indexBody),
          bytes: indexBytes,
          deleted: false,
          next_entry_no: 1,
          created_at: folder.created_at,
          updated_at: folder.updated_at,
          created_by: createdBy,
          updated_by: updatedBy,
        });
      }
      report.files_imported += 1;

      const seenLedgers = new Set<string>();
      for (const { filename, doc } of resolvedDocs) {
        const body = doc.body ?? "";
        const isLedger = filename === GOLDEN_ORDER_FILENAME || filename === HISTORY_FILENAME;
        if (isLedger) seenLedgers.add(filename);
        const nextEntry = isLedger ? parseMaxEntryNumber(body) + 1 : 1;
        const rev = Math.max(1, Number.isInteger(doc.revision) ? doc.revision! : 1);

        if (!dryRun) {
          store.upsertFileAndSnapshot({
            tenant,
            case_id: folder.id,
            filename,
            body,
            revision: rev,
            lines: countLines(body),
            bytes: utf8Bytes(body),
            deleted: false,
            next_entry_no: nextEntry,
            created_at: doc.created_at || folder.created_at,
            updated_at: doc.updated_at || folder.updated_at,
            created_by: doc.created_by || createdBy,
            updated_by: doc.updated_by || updatedBy,
          });
        }
        report.files_imported += 1;
      }

      // Guarantee golden-order.md and history.md exist for every migrated Case
      for (const ledger of [GOLDEN_ORDER_FILENAME, HISTORY_FILENAME]) {
        if (!seenLedgers.has(ledger)) {
          if (!dryRun) {
            store.upsertFileAndSnapshot({
              tenant,
              case_id: folder.id,
              filename: ledger,
              body: "",
              revision: 1,
              lines: 0,
              bytes: 0,
              deleted: false,
              next_entry_no: 1,
              created_at: folder.created_at,
              updated_at: folder.updated_at,
              created_by: createdBy,
              updated_by: updatedBy,
            });
          }
          report.files_imported += 1;
        }
      }

      report.cases_imported += 1;
    }
  };

  if (dryRun) {
    execute();
  } else {
    store.withWriteTx(execute);
  }

  return report;
}
