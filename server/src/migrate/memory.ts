import { importedPolicy } from "./templates.js";
import { closeSync, createReadStream, openSync, readSync } from "node:fs";
import { createInterface } from "node:readline";
import type { ExportEntryRow, ExportSnapshotRow, Vellum } from "@dandi007/vellum";
import { MEMORY_NAMESPACE } from "../storage.js";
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

interface ByteSlice {
  offset: number;
  length: number;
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

function normalizeActor(raw: unknown, fallback = "import"): string {
  const s = String(raw ?? "").trim();
  return /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/.test(s) ? s : fallback;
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

/**
 * Pass 1: validates NDJSON structure and indexes byte offsets of `memory_version` lines without retaining bodies in RAM.
 */
async function indexMemoryVersions(filePath: string): Promise<Map<string, ByteSlice[]>> {
  const versionsByKey = new Map<string, ByteSlice[]>();
  let offset = 0;
  let lineNo = 0;
  let leftover = Buffer.alloc(0);

  const processLine = (lineBuf: Buffer, lineOffset: number) => {
    lineNo += 1;
    const trimmed = lineBuf.toString("utf8").trim();
    if (!trimmed) return;
    let rec: Record<string, unknown>;
    try {
      rec = JSON.parse(trimmed) as Record<string, unknown>;
    } catch (err) {
      throw new FolioError("INVALID_INPUT", `Malformed JSON at line ${lineNo}: ${String(err)}`);
    }
    if (rec.kind === "memory_version") {
      const id = String(rec.doc_id ?? "").trim();
      const tenant = String(rec.tenant ?? "local").trim() || "local";
      if (id) {
        const key = `${tenant}\0${id}`;
        const list = versionsByKey.get(key) ?? [];
        list.push({ offset: lineOffset, length: lineBuf.length });
        versionsByKey.set(key, list);
      }
    } else if (rec.kind !== "memory_card") {
      throw new FolioError("INVALID_INPUT", `Line ${lineNo}: unexpected NDJSON kind '${String(rec.kind)}'`);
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
  return versionsByKey;
}

function readVersionSlices(fd: number, slices: ByteSlice[] | undefined): DocstoreMemoryVersion[] {
  if (!slices || slices.length === 0) return [];
  const out: DocstoreMemoryVersion[] = [];
  for (const s of slices) {
    const buf = Buffer.alloc(s.length);
    const n = readSync(fd, buf, 0, s.length, s.offset);
    if (n > 0) {
      out.push(JSON.parse(buf.subarray(0, n).toString("utf8").trim()) as DocstoreMemoryVersion);
    }
  }
  return out;
}

export async function migrateMemoryNdjsonFile(
  vellum: Vellum,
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

  const versionsByKey = await indexMemoryVersions(filePath);
  const fd = openSync(filePath, "r");
  const nowFallback = new Date().toISOString();

  async function* streamRows(): AsyncIterable<ExportEntryRow> {
    const seenKeys = new Set<string>();
    const rl = createInterface({ input: createReadStream(filePath, { encoding: "utf8" }), crlfDelay: Infinity });
    let lineNo = 0;
    for await (const rawLine of rl) {
      lineNo += 1;
      const line = rawLine.trim();
      if (!line) continue;
      const record = JSON.parse(line) as Record<string, unknown>;
      if (record.kind !== "memory_card") continue;

      const card = record as unknown as DocstoreMemoryCard;
      const id = String(card.id ?? card._id ?? "").trim();
      if (!id) {
        throw new FolioError("INVALID_INPUT", `Line ${lineNo}: memory_card missing id/_id`);
      }
      const tenant = String(card.tenant ?? "local").trim() || "local";
      const key = `${tenant}\0${id}`;
      const existing = seenKeys.has(key)
        ? true
        : (await vellum.entries(MEMORY_NAMESPACE).getEntry(
            { tenant, actor: "migration", scope: "read" },
            id,
            { includeDeleted: true },
          )) !== null;
      if (existing) {
        report.cards_skipped += 1;
        continue;
      }
      seenKeys.add(key);

      const createdAt = normalizeMigrationTimestamp(card.created_at, nowFallback, `${id}.created_at`);
      const updatedAt = normalizeMigrationTimestamp(card.updated_at, createdAt, `${id}.updated_at`);
      const createdBy = normalizeActor(card.created_by, "import");
      const updatedBy = normalizeActor(card.updated_by, createdBy);
      const rev = Number.isInteger(card.revision) && (card.revision as number) >= 1 ? (card.revision as number) : 1;
      const body = typeof card.body === "string" ? card.body : "";
      const description = validateDescription(card.meta?.description ?? "");
      const pinned = Boolean(card.meta?.pinned);
      const archived = card.status === "deprecated";
      const tags = buildCardTags(card);
      const title = (typeof card.title === "string" && card.title.trim().length > 0 ? card.title : id).slice(0, 300);

      const snapMap = new Map<number, ExportSnapshotRow>();
      for (const v of readVersionSlices(fd, versionsByKey.get(key))) {
        const vRev = Number(v.revision);
        if (!Number.isInteger(vRev) || vRev < 1 || vRev >= rev) continue;
        const vBody = typeof v.snapshot?.body === "string" ? v.snapshot.body : null;
        if (vBody === null || snapMap.has(vRev)) continue;
        const snapAt = normalizeMigrationTimestamp(v.at ?? v.snapshot?.updated_at, createdAt, `${id}@r${vRev}.at`);
        const actor = normalizeActor(v.actor ?? v.snapshot?.updated_by, createdBy);
        snapMap.set(vRev, {
          revision: vRev,
          body: vBody,
          lines: countLines(vBody),
          bytes: utf8Bytes(vBody),
          createdAt,
          updatedAt: snapAt,
          createdBy,
          updatedBy: actor,
        });
        report.snapshots_imported += 1;
      }

      const lines = countLines(body);
      const bytes = utf8Bytes(body);
      snapMap.set(rev, {
        revision: rev,
        body,
        lines,
        bytes,
        createdAt,
        updatedAt,
        createdBy,
        updatedBy,
      });

      report.cards_imported += 1;
      yield {
        kind: "entry",
        tenant,
        namespace: MEMORY_NAMESPACE,
        id,
        title,
        archived,
        tags,
        meta: { ...importedPolicy(MEMORY_NAMESPACE), description, pinned },
        revision: rev,
        deletedAt: null,
        createdAt,
        updatedAt,
        createdBy,
        updatedBy,
        files: [
          {
            filename: INDEX_FILENAME,
            body,
            revision: rev,
            lines,
            bytes,
            nextSeq: 1,
            deletedAt: null,
            createdAt,
            updatedAt,
            createdBy,
            updatedBy,
            snapshots: [...snapMap.values()].sort((a, b) => a.revision - b.revision),
          },
        ],
      };
    }
  }

  try {
    await vellum.importRows(streamRows(), { dryRun, skipExisting: true });
  } finally {
    closeSync(fd);
  }

  return report;
}
