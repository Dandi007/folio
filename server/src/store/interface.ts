import type {
  ActorContext,
  CaseKindFilter,
  CaseRecord,
  FileRecord,
  FileSnapshotRecord,
  SearchHit,
  TokenRecord,
} from "../types.js";

export interface ListCasesFilter {
  tenant: string;
  kind?: CaseKindFilter;
  pinned?: boolean;
  updated_since?: string;
  tag?: string;
  include_archived?: boolean;
  limit: number;
  cursor?: string;
}

export interface ListCasesResult {
  cases: CaseRecord[];
  next_cursor: string | null;
}

export interface SearchFilter {
  tenant: string;
  q: string;
  case_id?: string;
  kind?: CaseKindFilter;
  include_archived?: boolean;
  limit: number;
}

export interface MemoryIndexData {
  active_count: number;
  pinned: CaseRecord[];
}

export type FileMetaRecord = Omit<FileRecord, "body">;

export interface FolioStore {
  close(): void;

  // Transactions (serializes writers for strict CAS & contiguous ledger numbering)
  withWriteTx<T>(fn: () => T): T;
  withWriteTxAsync<T>(fn: () => Promise<T>): Promise<T>;

  // Cases
  getCase(tenant: string, caseId: string): CaseRecord | null;
  insertCase(c: CaseRecord): void;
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
  ): void;
  touchCaseActivity(tenant: string, caseId: string, updatedAt: string, updatedBy: string): void;
  listCases(filter: ListCasesFilter): ListCasesResult;
  getMemoryIndexData(tenant: string): MemoryIndexData;

  // Files & Snapshots
  getFile(tenant: string, caseId: string, filename: string, includeDeleted?: boolean): FileRecord | null;
  listFileMetas(tenant: string, caseId: string): FileMetaRecord[];
  listFiles(tenant: string, caseId: string): FileRecord[];
  upsertFileAndSnapshot(file: FileRecord, opts?: { skipFts?: boolean; overwriteCreateMeta?: boolean }): void;
  insertFileSnapshot(snap: FileSnapshotRecord): void;
  markFileDeleted(tenant: string, caseId: string, filename: string, updatedAt: string, updatedBy: string): void;
  getFileSnapshot(tenant: string, caseId: string, filename: string, revision: number): FileSnapshotRecord | null;

  // Search
  search(filter: SearchFilter): SearchHit[];
  rebuildSearchIndex(): number;

  // Tokens
  insertToken(rec: TokenRecord): void;
  findTokenByHash(tokenHash: string): TokenRecord | null;
  revokeToken(id: string, revokedAt: string): boolean;
  listTokens(tenant?: string): TokenRecord[];

  // Helpers
  actorExists?(actor: ActorContext): boolean;
}
