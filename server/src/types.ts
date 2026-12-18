export type FolioErrorCode =
  | "NOT_FOUND"
  | "REVISION_CONFLICT"
  | "APPEND_ONLY"
  | "PROTECTED_FILE"
  | "SUPERSEDES_NOT_FOUND"
  | "EDIT_NOT_FOUND"
  | "EDIT_AMBIGUOUS"
  | "INVALID_INPUT"
  | "FORBIDDEN"
  | "BINARY_FILE"
  | "CONTENT_KIND_MISMATCH"
  | "STORAGE_UNAVAILABLE";

export type ContentKind = "text" | "binary";

export interface FolioWarning {
  code: string;
  message: string;
}

export interface FolioErrorDetails {
  current_revision?: number;
  matching_lines?: number[];
  [key: string]: unknown;
}

export class FolioError extends Error {
  readonly code: FolioErrorCode;
  readonly details?: FolioErrorDetails;

  constructor(code: FolioErrorCode, message: string, details?: FolioErrorDetails) {
    super(message);
    this.name = "FolioError";
    this.code = code;
    this.details = details;
  }

  toPayload(): Record<string, unknown> {
    return {
      code: this.code,
      message: this.message,
      ...(this.details?.current_revision !== undefined ? { current_revision: this.details.current_revision } : {}),
      ...(this.details?.matching_lines !== undefined ? { matching_lines: this.details.matching_lines } : {}),
      ...(this.details ? { details: this.details } : {}),
    };
  }
}

export type TokenScope = "read" | "write";
export type CaseKind = "case" | "memory";
export type CaseKindFilter = CaseKind | "all";

export interface ActorContext {
  tenant: string;
  actor: string;
  scope: TokenScope;
  namespaces?: readonly string[];
}

export interface CaseRecord {
  id: string;
  tenant: string;
  kind: CaseKind;
  title: string;
  description: string;
  pinned: boolean;
  archived: boolean;
  tags: string[];
  revision: number;
  created_at: string;
  updated_at: string;
  created_by: string;
  updated_by: string;
}

export interface FileRecord {
  tenant: string;
  case_id: string;
  filename: string;
  content_kind?: ContentKind;
  mime_type?: string;
  sha256?: string | null;
  body: string;
  revision: number;
  lines: number;
  bytes: number;
  deleted: boolean;
  next_entry_no: number;
  created_at: string;
  updated_at: string;
  created_by: string;
  updated_by: string;
}

export interface FileSnapshotRecord {
  tenant: string;
  case_id: string;
  filename: string;
  content_kind?: ContentKind;
  mime_type?: string;
  sha256?: string | null;
  revision: number;
  body: string;
  lines: number;
  bytes: number;
  created_at: string;
  updated_at: string;
  created_by: string;
  updated_by: string;
}

export interface TokenRecord {
  id: string;
  token_hash: string;
  tenant: string;
  actor: string;
  scope: TokenScope;
  label: string;
  created_at: string;
  expires_at: string | null;
  revoked_at: string | null;
}

export interface SearchHit {
  case_id: string;
  kind: CaseKind;
  filename: string;
  line: number;
  snippet: string;
  revision: number;
  lines: number;
  bytes: number;
}

export interface EditOp {
  old: string;
  new: string;
}
