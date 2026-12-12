import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import type { FolioStore } from "../store/interface.js";
import { FolioError } from "../types.js";
import { countLines, INDEX_FILENAME, normalizeTags, utf8Bytes, validateDescription } from "../validation.js";

export interface DocstoreMemoryCard {
  _id?: string;
  id?: string;
  tenant?: string;
  title: string;
  body?: string;
  tags?: string[];
  status?: string;
  revision?: number;
  created_at?: string;
  updated_at?: string;
  created_by?: string;
  updated_by?: string;
  meta?: {
    description?: string;
    type?: string | null;
    pinned?: boolean | null;
    last_verified?: string | null;
  };
}

export interface DocstoreMemoryVersion {
  doc_id: string;
  tenant?: string;
  revision: number;
  actor?: string;
  at?: string;
  snapshot?: {
    body?: string;
    created_at?: string;
    updated_at?: string;
    created_by?: string;
    updated_by?: string;
  };
}

export interface MemoryMigrationReport {
  dry_run: boolean;
  cards_imported: number;
  cards_skipped: number;
  snapshots_imported: number;
  warnings: string[];
}

function normalizeMigrationTimestamp(raw: unknown, fallback: string, field: string): string {
  if (raw === undefined || raw === null || raw === "") {
    return fallback;
  }
  if (typeof raw !== "string") {
    throw new FolioError("INVALID_INPUT", `Migration field '${field}' must be an ISO timestamp string`);
  }
  const ms = Date.parse(raw);
  if (Number.isNaN(ms)) {
    throw new FolioError("INVALID_INPUT", `Migration field '${field}' is not a valid ISO timestamp: '${raw}'`);
  }
  return new Date(ms).toISOString();
}

function buildCardTags(card: DocstoreMemoryCard): string[] {
  const rawTags: string[] = [...(Array.isArray(card.tags) ? card.tags : [])];
  const cardType = card.meta?.type;
  if (typeof cardType === "string" && cardType.trim().length > 0) {
    rawTags.push(`type:${cardType.trim().toLowerCase()}`);
  }
  if (card.status === "deprecated") {
    rawTags.push("deprecated");
  } else if (card.status === "stale") {
    rawTags.push("stale");
  }
  return normalizeTags(rawTags);
}

export async function migrateMemoryNdjsonFile(
  store: FolioStore,
  filePath: string,
  opts?: { dryRun?: boolean },
): Promise<MemoryMigrationReport> {
  const dryRun = Boolean(opts?.dryRun);
  const report: MemoryMigrationReport = {
    dry_run: dryRun,
    cards_imported: 0,
    cards_skipped: 0,
    snapshots_imported: 0,
    warnings: [],
  };

  const nowFallback = new Date().toISOString();
  const importedCards = new Map<string, { tenant: string; currentRev: number; createdAt: string; createdBy: string }>();
  const pendingVersions: DocstoreMemoryVersion[] = [];

  await store.withWriteTxAsync(async () => {
    const rl = createInterface({
      input: createReadStream(filePath, { encoding: "utf8" }),
      crlfDelay: Infinity,
    });

    let lineNo = 0;
    for await (const rawLine of rl) {
      lineNo += 1;
      const line = rawLine.trim();
      if (line.length === 0) continue;

      let record: Record<string, unknown>;
      try {
        record = JSON.parse(line) as Record<string, unknown>;
      } catch (err) {
        throw new FolioError("INVALID_INPUT", `Malformed JSON at line ${lineNo}: ${String(err)}`);
      }

      const kind = record.kind;
      if (kind === "memory_card") {
        const card = record as unknown as DocstoreMemoryCard;
        const id = String(card.id ?? card._id ?? "").trim();
        if (!id) {
          throw new FolioError("INVALID_INPUT", `Line ${lineNo}: memory_card missing id/_id`);
        }
        const tenant = String(card.tenant ?? "local").trim() || "local";
        const key = `${tenant}\0${id}`;
        if (importedCards.has(key) || store.getCase(tenant, id) !== null) {
          report.cards_skipped += 1;
          continue;
        }

        const createdAt = normalizeMigrationTimestamp(card.created_at, nowFallback, `${id}.created_at`);
        const updatedAt = normalizeMigrationTimestamp(card.updated_at, createdAt, `${id}.updated_at`);
        const createdBy = String(card.created_by ?? "import");
        const updatedBy = String(card.updated_by ?? createdBy);
        const rev = Number.isInteger(card.revision) && (card.revision as number) >= 1 ? (card.revision as number) : 1;
        const body = typeof card.body === "string" ? card.body : "";
        const description = validateDescription(card.meta?.description ?? "");
        const pinned = Boolean(card.meta?.pinned);
        const archived = card.status === "deprecated";
        const tags = buildCardTags(card);
        const title = (typeof card.title === "string" && card.title.trim().length > 0 ? card.title : id).slice(0, 300);

        if (!dryRun) {
          store.insertCase({
            id,
            tenant,
            kind: "memory",
            title,
            description,
            pinned,
            archived,
            tags,
            revision: rev,
            created_at: createdAt,
            updated_at: updatedAt,
            created_by: createdBy,
            updated_by: updatedBy,
          });
          store.upsertFileAndSnapshot(
            {
              tenant,
              case_id: id,
              filename: INDEX_FILENAME,
              body,
              revision: rev,
              lines: countLines(body),
              bytes: utf8Bytes(body),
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
        importedCards.set(key, { tenant, currentRev: rev, createdAt, createdBy });
        report.cards_imported += 1;
      } else if (kind === "memory_version") {
        pendingVersions.push(record as unknown as DocstoreMemoryVersion);
      } else {
        throw new FolioError("INVALID_INPUT", `Line ${lineNo}: unexpected NDJSON kind '${String(kind)}'`);
      }
    }

    for (const v of pendingVersions) {
      const id = String(v.doc_id ?? "").trim();
      const tenant = String(v.tenant ?? "local").trim() || "local";
      const key = `${tenant}\0${id}`;
      const parent = importedCards.get(key);
      if (!parent) continue;
      const vRev = Number(v.revision);
      if (!Number.isInteger(vRev) || vRev < 1 || vRev >= parent.currentRev) continue;
      const body = typeof v.snapshot?.body === "string" ? v.snapshot.body : null;
      if (body === null) continue;
      const snapAt = normalizeMigrationTimestamp(v.at ?? v.snapshot?.updated_at, parent.createdAt, `${id}@r${vRev}.at`);
      const actor = String(v.actor ?? v.snapshot?.updated_by ?? parent.createdBy);
      if (!dryRun) {
        store.insertFileSnapshot({
          tenant,
          case_id: id,
          filename: INDEX_FILENAME,
          revision: vRev,
          body,
          lines: countLines(body),
          bytes: utf8Bytes(body),
          created_at: parent.createdAt,
          updated_at: snapAt,
          created_by: parent.createdBy,
          updated_by: actor,
        });
      }
      report.snapshots_imported += 1;
    }
  });

  if (!dryRun && report.cards_imported > 0) {
    store.rebuildSearchIndex();
  }

  return report;
}
