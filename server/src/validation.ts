import { FolioError, type CaseKind, type CaseKindFilter, type EditOp, type FolioWarning } from "./types.js";

export const INDEX_FILENAME = "index.md";
export const GOLDEN_ORDER_FILENAME = "golden-order.md";
export const HISTORY_FILENAME = "history.md";
export const APPEND_ONLY_FILES = new Set<string>([GOLDEN_ORDER_FILENAME, HISTORY_FILENAME]);

export const INDEX_WARN_BYTES = 8192;
export const DEFAULT_MAX_FILE_BYTES = Number(process.env.FOLIO_MAX_FILE_BYTES ?? 1024 * 1024);
export const DEFAULT_MAX_BINARY_BYTES = Number(process.env.FOLIO_MAX_BINARY_BYTES ?? 100 * 1024 * 1024);
export const DEFAULT_READ_MAX_LINES = 400;
export const DEFAULT_READ_MAX_BYTES = 32 * 1024;

export function utf8Bytes(s: string): number {
  return Buffer.byteLength(s, "utf8");
}

export function countLines(body: string): number {
  if (body.length === 0) return 0;
  return body.split("\n").length;
}

export function assertNoNul(field: string, value: string): void {
  if (value.includes("\u0000")) {
    throw new FolioError("INVALID_INPUT", `${field} must not contain NUL bytes`);
  }
}

export function validateTitle(title: unknown): string {
  if (typeof title !== "string") {
    throw new FolioError("INVALID_INPUT", "title must be a string");
  }
  assertNoNul("title", title);
  const trimmed = title.trim();
  if (trimmed.length === 0) {
    throw new FolioError("INVALID_INPUT", "title must not be empty");
  }
  if (title.length > 300) {
    throw new FolioError("INVALID_INPUT", "title must be at most 300 characters");
  }
  return title;
}

export function validateCaseKind(kind: unknown): CaseKind {
  if (kind === undefined) return "case";
  if (kind === "case" || kind === "memory") return kind;
  throw new FolioError("INVALID_INPUT", "kind must be 'case' or 'memory'");
}

export function validateCaseKindFilter(kind: unknown, fallback: CaseKindFilter): CaseKindFilter {
  if (kind === undefined) return fallback;
  if (kind === "case" || kind === "memory" || kind === "all") return kind;
  throw new FolioError("INVALID_INPUT", "kind must be 'case', 'memory', or 'all'");
}

export function validateDescription(description: unknown): string {
  if (description === undefined) return "";
  if (typeof description !== "string") {
    throw new FolioError("INVALID_INPUT", "description must be a string");
  }
  assertNoNul("description", description);
  const normalized = description.replace(/[\r\n\u2028\u2029]+/g, " ").trim();
  if (normalized.length > 600) {
    throw new FolioError("INVALID_INPUT", "description must be at most 600 characters");
  }
  return normalized;
}

export function validateFilename(filename: unknown): string {
  if (typeof filename !== "string") {
    throw new FolioError("INVALID_INPUT", "filename must be a string");
  }
  if (filename.length === 0 || filename.length > 512) {
    throw new FolioError("INVALID_INPUT", "filename length must be between 1 and 512 characters");
  }
  if (filename.startsWith("/") || filename.endsWith("/")) {
    throw new FolioError("INVALID_INPUT", "filename must not start or end with '/'");
  }
  if (filename.includes("\\") || /[\x00-\x1f\x7f]/.test(filename)) {
    throw new FolioError("INVALID_INPUT", "filename must not contain '\\' or control characters");
  }
  const segments = filename.split("/");
  for (const seg of segments) {
    if (seg.length === 0 || seg.length > 255) {
      throw new FolioError("INVALID_INPUT", "each filename path segment must be 1-255 characters (no empty '//' segments)");
    }
    if (seg === "." || seg === "..") {
      throw new FolioError("INVALID_INPUT", "filename path segments must not be '.' or '..'");
    }
  }
  return filename;
}

export function validateFilenamePrefix(prefix: unknown): string {
  if (typeof prefix !== "string") {
    throw new FolioError("INVALID_INPUT", "prefix must be a string");
  }
  if (prefix.length === 0 || prefix.length > 512) {
    throw new FolioError("INVALID_INPUT", "prefix length must be between 1 and 512 characters");
  }
  if (prefix.startsWith("/")) {
    throw new FolioError("INVALID_INPUT", "prefix must not start with '/'");
  }
  if (prefix.includes("\\") || /[\x00-\x1f\x7f]/.test(prefix)) {
    throw new FolioError("INVALID_INPUT", "prefix must not contain '\\' or control characters");
  }
  const trimmed = prefix.endsWith("/") ? prefix.slice(0, -1) : prefix;
  if (trimmed.length === 0) {
    throw new FolioError("INVALID_INPUT", "prefix must not be '/'");
  }
  const segments = trimmed.split("/");
  for (const seg of segments) {
    if (seg.length === 0 || seg.length > 255) {
      throw new FolioError("INVALID_INPUT", "prefix must not contain empty '//' segments or segments > 255 characters");
    }
    if (seg === "." || seg === "..") {
      throw new FolioError("INVALID_INPUT", "prefix path segments must not be '.' or '..'");
    }
  }
  return prefix;
}

export function normalizeTags(tags: unknown): string[] {
  if (tags === undefined) return [];
  if (!Array.isArray(tags)) {
    throw new FolioError("INVALID_INPUT", "tags must be an array of strings");
  }
  const out = new Set<string>();
  for (const raw of tags) {
    if (typeof raw !== "string") {
      throw new FolioError("INVALID_INPUT", "each tag must be a string");
    }
    const clean = raw.trim().toLowerCase();
    if (clean.length > 0) {
      out.add(clean);
    }
  }
  return [...out];
}

export function validateFileBody(body: unknown, maxBytes = DEFAULT_MAX_FILE_BYTES): { body: string; bytes: number; lines: number } {
  if (typeof body !== "string") {
    throw new FolioError("INVALID_INPUT", "body must be a UTF-8 string");
  }
  assertNoNul("body", body);
  const bytes = utf8Bytes(body);
  if (bytes > maxBytes) {
    throw new FolioError("INVALID_INPUT", `file size ${bytes} bytes exceeds limit of ${maxBytes} bytes`);
  }
  return { body, bytes, lines: countLines(body) };
}

export function checkIndexSizeWarning(filename: string, bytes: number): FolioWarning[] {
  if (filename === INDEX_FILENAME && bytes > INDEX_WARN_BYTES) {
    return [
      {
        code: "INDEX_TOO_LARGE",
        message: `index.md is ${bytes} bytes (exceeds ${INDEX_WARN_BYTES} bytes); move details into free docs to keep index.md one page.`,
      },
    ];
  }
  return [];
}

export function buildDefaultIndex(title: string, kind: CaseKind = "case"): string {
  const locale = (process.env.FOLIO_DEFAULT_LOCALE ?? "en").toLowerCase();
  if (kind === "memory") {
    if (locale === "zh") {
      return `# ${title}\n\n## Fact\n\n## How to Verify\n\n## References\n`;
    }
    return `# ${title}\n\n## Fact\n\n## How to Verify\n\n## References\n`;
  }
  if (locale === "zh") {
    return `# ${title}\n\n## 目标\n\n## 当前状态\n\n## 下一步\n`;
  }
  return `# ${title}\n\n## Goal\n\n## Status\n\n## Next\n`;
}

export function findAllMatches(text: string, needle: string, maxMatches = 20): { lines: number[]; firstIndex: number } {
  const lines: number[] = [];
  let firstIndex = -1;
  if (needle.length === 0) return { lines, firstIndex };

  let pos = 0;
  let scannedPos = 0;
  let currentLine = 1;

  while (pos <= text.length - needle.length) {
    const idx = text.indexOf(needle, pos);
    if (idx === -1) break;
    if (firstIndex === -1) firstIndex = idx;

    for (let i = scannedPos; i < idx; i++) {
      if (text.charCodeAt(i) === 10 /* '\n' */) {
        currentLine += 1;
      }
    }
    scannedPos = idx;
    lines.push(currentLine);
    if (lines.length >= maxMatches) {
      break;
    }
    // Advance by 1 so overlapping matches (e.g., "aa" in "aaa") are detected as ambiguous
    pos = idx + 1;
  }
  return { lines, firstIndex };
}

export function findAllMatchLines(text: string, needle: string, maxMatches = 20): number[] {
  return findAllMatches(text, needle, maxMatches).lines;
}

export function applyAtomicEdits(originalBody: string, edits: unknown): string {
  if (!Array.isArray(edits) || edits.length === 0) {
    throw new FolioError("INVALID_INPUT", "edits must be a non-empty array of { old, new } objects");
  }

  let working = originalBody;
  for (let i = 0; i < edits.length; i++) {
    const item = edits[i] as Partial<EditOp> | null;
    if (!item || typeof item.old !== "string" || typeof item.new !== "string") {
      throw new FolioError("INVALID_INPUT", `edits[${i}] must have string 'old' and 'new' fields`);
    }
    if (item.old.length === 0) {
      throw new FolioError("INVALID_INPUT", `edits[${i}].old must not be empty`);
    }
    assertNoNul(`edits[${i}].old`, item.old);
    assertNoNul(`edits[${i}].new`, item.new);

    const { lines: matchLines, firstIndex } = findAllMatches(working, item.old);
    if (matchLines.length === 0) {
      throw new FolioError("EDIT_NOT_FOUND", `edits[${i}].old was not found in document`);
    }
    if (matchLines.length > 1) {
      throw new FolioError(
        "EDIT_AMBIGUOUS",
        `edits[${i}].old matched ${matchLines.length} locations at lines ${matchLines.join(", ")}; add surrounding context lines`,
        { matching_lines: matchLines },
      );
    }

    working = working.slice(0, firstIndex) + item.new + working.slice(firstIndex + item.old.length);
  }

  return working;
}

function truncateUtf8ToBytes(str: string, maxBytes: number): string {
  const buf = Buffer.from(str, "utf8");
  if (buf.length <= maxBytes) return str;
  let end = maxBytes;
  // Back up over UTF-8 continuation bytes (10xxxxxx)
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  return buf.subarray(0, end).toString("utf8");
}

export interface SlicedBody {
  body: string;
  total_lines: number;
  start_line: number;
  end_line: number;
  has_more: boolean;
}

export function sliceLineRange(
  body: string,
  startLine?: number,
  endLine?: number,
  maxLines = DEFAULT_READ_MAX_LINES,
  maxBytes = DEFAULT_READ_MAX_BYTES,
): SlicedBody {
  if (body.length === 0) {
    return { body: "", total_lines: 0, start_line: 0, end_line: 0, has_more: false };
  }

  const allLines = body.split("\n");
  const total = allLines.length;

  const start = startLine === undefined ? 1 : startLine;
  if (!Number.isInteger(start) || start < 1) {
    throw new FolioError("INVALID_INPUT", "start_line must be an integer >= 1");
  }
  if (endLine !== undefined && (!Number.isInteger(endLine) || endLine < start)) {
    throw new FolioError("INVALID_INPUT", "end_line must be an integer >= start_line");
  }
  if (start > total) {
    return { body: "", total_lines: total, start_line: start, end_line: total, has_more: false };
  }

  const requestedEnd = endLine === undefined ? Math.min(total, start + maxLines - 1) : Math.min(total, endLine);
  const selected: string[] = [];
  let accBytes = 0;
  let actualEnd = start - 1;
  let lineTruncated = false;

  for (let lineNo = start; lineNo <= requestedEnd; lineNo++) {
    const formatted = `${lineNo}: ${allLines[lineNo - 1]}`;
    const nextBytes = utf8Bytes(formatted) + (selected.length > 0 ? 1 : 0);
    if (endLine === undefined && accBytes + nextBytes > maxBytes) {
      if (selected.length === 0) {
        selected.push(truncateUtf8ToBytes(formatted, maxBytes));
        actualEnd = lineNo;
        lineTruncated = true;
      }
      break;
    }
    selected.push(formatted);
    accBytes += nextBytes;
    actualEnd = lineNo;
  }

  return {
    body: selected.join("\n"),
    total_lines: total,
    start_line: start,
    end_line: actualEnd,
    has_more: lineTruncated || actualEnd < total,
  };
}

export function formatEntryDate(now: Date): string {
  // Default deployment timezone CST (+08:00) or UTC via env FOLIO_TIMEZONE
  const tz = process.env.FOLIO_TIMEZONE ?? "Asia/Shanghai";
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(now);
    const y = parts.find((p) => p.type === "year")?.value;
    const m = parts.find((p) => p.type === "month")?.value;
    const d = parts.find((p) => p.type === "day")?.value;
    if (y && m && d) return `${y}-${m}-${d}`;
  } catch {
    // fallback to UTC
  }
  return now.toISOString().slice(0, 10);
}

export function parseEntryNumbers(body: string): Set<number> {
  const re = /^###\s+\d{4}-\d{2}-\d{2}\s+·\s+#(\d+)\b/gm;
  const nums = new Set<number>();
  for (const m of body.matchAll(re)) {
    const n = Number(m[1]);
    if (Number.isInteger(n) && n >= 1) nums.add(n);
  }
  return nums;
}

export function parseMaxEntryNumber(body: string): number {
  let max = 0;
  for (const n of parseEntryNumbers(body)) {
    if (n > max) max = n;
  }
  return max;
}

export function renderGoldenOrderEntry(
  entryNo: number,
  dateStr: string,
  params: { title: string; quote: string; source?: string; points?: string[]; supersedes?: number[] },
): string {
  const lines: string[] = [`### ${dateStr} · #${entryNo} ${params.title.trim()}`];
  if (params.source && params.source.trim().length > 0) {
    lines.push(`- 来源：${params.source.trim()}`);
  }
  // Indent continuation lines across ALL Unicode line terminators (CRLF, LF, bare CR, U+2028, U+2029)
  // so quoted text can never begin at column 0 and spoof a `### YYYY-MM-DD · #N` ledger heading.
  const indentedQuote = params.quote.trim().replace(/\r\n|[\r\n\u2028\u2029]/g, "\n  ");
  lines.push(`- 原话：「${indentedQuote}」`);
  if (params.supersedes && params.supersedes.length > 0) {
    lines.push(`- 取代：${params.supersedes.map((n) => `#${n}`).join(", ")}`);
  }
  if (params.points && params.points.length > 0) {
    for (const pt of params.points) {
      const trimmed = pt.trim();
      if (trimmed.length > 0) {
        lines.push(`- ${trimmed.replace(/\r\n|[\r\n\u2028\u2029]/g, "\n  ")}`);
      }
    }
  }
  return lines.join("\n") + "\n";
}

export function renderHistoryEntry(
  entryNo: number,
  dateStr: string,
  params: { title: string; body: string },
): string {
  return `### ${dateStr} · #${entryNo} ${params.title.trim()}\n\n${params.body.trim()}\n`;
}

export function appendLedgerBlock(existingBody: string, header: string, block: string): string {
  const base = existingBody.trim().length === 0 ? `${header}\n` : existingBody.endsWith("\n") ? existingBody : `${existingBody}\n`;
  return `${base}\n${block}`;
}

export function validateSingleLine(field: string, value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new FolioError("INVALID_INPUT", `${field} must be a non-empty string`);
  }
  assertNoNul(field, value);
  if (/[\r\n]/.test(value)) {
    throw new FolioError("INVALID_INPUT", `${field} must be a single line`);
  }
  return value.trim();
}

export function validateNonEmptyText(field: string, value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new FolioError("INVALID_INPUT", `${field} must be a non-empty string`);
  }
  assertNoNul(field, value);
  return value.trim();
}

export function normalizeIsoTimestamp(field: string, value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new FolioError("INVALID_INPUT", `${field} must be a valid ISO-8601 timestamp string`);
  }
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) {
    throw new FolioError("INVALID_INPUT", `${field} is not a valid ISO-8601 timestamp: '${value}'`);
  }
  return new Date(ms).toISOString();
}

// Object-root JSON Merge Patch. Copy own keys only, including literal "__proto__".
export function mergeMetadata(current: unknown, patch: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = Object.assign(Object.create(null),
    current && typeof current === "object" && !Array.isArray(current) ? current : {});
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete result[key];
    else if (typeof value === "object" && !Array.isArray(value)) {
      result[key] = mergeMetadata(result[key], value as Record<string, unknown>);
    } else result[key] = value;
  }
  return result;
}
