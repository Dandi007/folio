#!/usr/bin/env node
import { migrateTemplates } from "./migrate/templates.js";
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  createReadStream,
  createWriteStream,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, extname, join, parse, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable, Transform } from "node:stream";
import { S3BlobStore } from "@dandi007/vellum";
import { TokenAuth } from "./auth.js";
import { migrateDocstoreExport, migrateDocstoreNdjsonFile, type DocstoreExportPayload } from "./migrate/docstore.js";
import {
  inspectLegacySqlite,
  readLegacyFolioSqliteRows,
  verifyLegacyMigrationParity,
} from "./migrate/legacy-sqlite.js";
import { migrateMemoryNdjsonFile } from "./migrate/memory.js";
import { FolioService } from "./service.js";
import { openFolioVellum, resolveFolioBlobConfig, resolveFolioStorageConfig } from "./storage.js";
import type { CaseKindFilter, TokenScope } from "./types.js";
import { validateFilename } from "./validation.js";

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const MANAGED_BLOB_KEY_RE = /^[a-z0-9][a-z0-9-]{0,63}\/sha256\/([0-9a-f]{2})\/([0-9a-f]{2})\/([0-9a-f]{64})$/;

function isManagedBlobKey(key: string): boolean {
  const m = MANAGED_BLOB_KEY_RE.exec(key);
  if (!m) return false;
  return m[1] === m[3].slice(0, 2) && m[2] === m[3].slice(2, 4);
}

const MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".pdf": "application/pdf",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".zip": "application/zip",
  ".gz": "application/gzip",
  ".tar": "application/x-tar",
  ".tgz": "application/gzip",
  ".json": "application/json",
  ".jsonl": "application/x-ndjson",
  ".csv": "text/csv; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

function inferMimeType(filePath: string): string {
  return MIME_BY_EXT[extname(filePath).toLowerCase()] ?? "application/octet-stream";
}

function encodeCaseFileUrl(baseUrl: string, caseId: string, remotePath: string): string {
  const cleanBase = baseUrl.replace(/\/+$/, "");
  const encodedPath = remotePath
    .split("/")
    .map((s) => encodeURIComponent(s))
    .join("/");
  return `${cleanBase}/v1/cases/${encodeURIComponent(caseId)}/files/${encodedPath}`;
}

async function runAssetCommand(sub: string | undefined, positionals: string[], flags: Record<string, string | boolean>, asJson: boolean): Promise<void> {
  const baseUrl =
    (typeof flags["url"] === "string" ? flags["url"] : undefined) ??
    process.env["FOLIO_BASE_URL"] ??
    process.env["FOLIO_URL"]?.replace(/\/mcp\/?$/, "");
  if (!baseUrl) {
    throw new Error("Missing server URL: pass --url or set FOLIO_BASE_URL / FOLIO_URL");
  }
  const token = (typeof flags["token"] === "string" ? flags["token"] : undefined) ?? process.env["FOLIO_TOKEN"];
  const headers: Record<string, string> = {};
  if (token) {
    headers["authorization"] = `Bearer ${token}`;
  }

  if (sub === "put") {
    const caseId = (typeof flags["case"] === "string" ? flags["case"] : positionals[2]) ?? "";
    const remotePath = validateFilename((typeof flags["path"] === "string" ? flags["path"] : positionals[3]) ?? "");
    const localFile = (typeof flags["file"] === "string" ? flags["file"] : positionals[4]) ?? "";
    if (!caseId || !localFile) {
      throw new Error("Usage: folio-cli asset put <case_id> <remote_path> <local_file> [--mime <type>] [--expected-revision <n>] [--url <url>] [--token <token>]");
    }
    const st = statSync(localFile);
    if (!st.isFile()) {
      throw new Error(`Not a regular file: ${localFile}`);
    }
    const mime = typeof flags["mime"] === "string" ? flags["mime"] : inferMimeType(localFile);
    const expectedRev = typeof flags["expected-revision"] === "string" ? flags["expected-revision"] : undefined;
    const targetUrl =
      encodeCaseFileUrl(baseUrl, caseId, remotePath) +
      (expectedRev !== undefined ? `?expected_revision=${encodeURIComponent(expectedRev)}` : "");

    const uploadHash = createHash("sha256");
    let streamedBytes = 0;
    const hashTap = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        uploadHash.update(chunk);
        streamedBytes += chunk.byteLength;
        cb(null, chunk);
      },
    });
    const bodyStream = Readable.toWeb(createReadStream(localFile).pipe(hashTap)) as unknown as BodyInit;
    const res = await fetch(targetUrl, {
      method: "PUT",
      headers: {
        ...headers,
        "content-type": mime,
        "content-length": String(st.size),
      },
      body: bodyStream,
      duplex: "half",
    } as RequestInit & { duplex: "half" });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}: ${text}`);
    }
    const parsed = JSON.parse(text) as Record<string, unknown>;
    const localSha = uploadHash.digest("hex");
    if (typeof parsed["sha256"] !== "string" || parsed["sha256"] !== localSha) {
      throw new Error(
        `Upload integrity check failed for ${caseId}/${remotePath}: local sha256=${localSha}, server returned ${String(parsed["sha256"])}`,
      );
    }
    if (typeof parsed["bytes"] !== "number" || parsed["bytes"] !== streamedBytes) {
      throw new Error(
        `Upload byte-length mismatch for ${caseId}/${remotePath}: sent ${streamedBytes}, server returned ${String(parsed["bytes"])}`,
      );
    }
    console.log(
      asJson
        ? JSON.stringify(parsed)
        : `Uploaded ${caseId}/${remotePath} (rev ${parsed["revision"]}, ${parsed["bytes"]} bytes, sha256=${parsed["sha256"]})`,
    );
    return;
  }

  if (sub === "get") {
    const caseId = (typeof flags["case"] === "string" ? flags["case"] : positionals[2]) ?? "";
    const remotePath = validateFilename((typeof flags["path"] === "string" ? flags["path"] : positionals[3]) ?? "");
    const outFile = (typeof flags["out"] === "string" ? flags["out"] : positionals[4]) ?? "";
    if (!caseId || !outFile) {
      throw new Error("Usage: folio-cli asset get <case_id> <remote_path> <out_file> [--at-revision <n>] [--url <url>] [--token <token>]");
    }
    const atRev = typeof flags["at-revision"] === "string" ? flags["at-revision"] : undefined;
    const targetUrl =
      encodeCaseFileUrl(baseUrl, caseId, remotePath) +
      (atRev !== undefined ? `?at_revision=${encodeURIComponent(atRev)}` : "");

    const res = await fetch(targetUrl, { method: "GET", headers });
    if (!res.ok || !res.body) {
      const errText = await res.text().catch(() => "");
      throw new Error(`HTTP ${res.status}: ${errText}`);
    }
    const expectedSha = res.headers.get("x-folio-sha256");
    if (!expectedSha || !SHA256_HEX_RE.test(expectedSha)) {
      throw new Error(`Server response for ${caseId}/${remotePath} is missing a valid X-Folio-Sha256 header`);
    }
    const revisionHeader = res.headers.get("x-folio-revision");
    const absOut = resolve(outFile);
    mkdirSync(dirname(absOut), { recursive: true });
    const tmpOut = `${absOut}.tmp-${process.pid}-${Date.now()}`;
    const hash = createHash("sha256");
    let totalBytes = 0;
    const ws = createWriteStream(tmpOut);
    const reader = res.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          hash.update(value);
          totalBytes += value.byteLength;
          if (!ws.write(value)) {
            await new Promise<void>((r) => ws.once("drain", r));
          }
        }
      }
      await new Promise<void>((r, rej) => {
        ws.end((err?: Error | null) => (err ? rej(err) : r()));
      });
      const actualSha = hash.digest("hex");
      if (actualSha !== expectedSha) {
        throw new Error(`SHA-256 verification failed for ${caseId}/${remotePath}: expected ${expectedSha}, got ${actualSha}`);
      }
      renameSync(tmpOut, absOut);
      const out = {
        ok: true,
        case_id: caseId,
        filename: remotePath,
        out: absOut,
        bytes: totalBytes,
        sha256: actualSha,
        revision: revisionHeader ? Number(revisionHeader) : undefined,
      };
      console.log(asJson ? JSON.stringify(out) : `Downloaded ${caseId}/${remotePath} -> ${absOut} (${totalBytes} bytes, sha256=${actualSha})`);
    } catch (err) {
      ws.destroy();
      try {
        unlinkSync(tmpOut);
      } catch {
        // Ignore cleanup failure
      }
      throw err;
    } finally {
      reader.releaseLock();
    }
    return;
  }

  throw new Error("Usage: folio-cli asset <put|get> ...");
}

function isNdjsonFile(filePath: string): boolean {
  if (filePath.endsWith(".ndjson") || filePath.endsWith(".jsonl")) return true;
  const fd = openSync(filePath, "r");
  try {
    const buf = Buffer.alloc(4096);
    const bytesRead = readSync(fd, buf, 0, buf.length, 0);
    const head = buf.subarray(0, bytesRead).toString("utf8").trimStart();
    const firstNewline = head.indexOf("\n");
    if (firstNewline === -1) return false;
    const firstLine = head.slice(0, firstNewline).trim();
    if (!firstLine.startsWith("{") || !firstLine.endsWith("}")) return false;
    const parsed = JSON.parse(firstLine) as { kind?: unknown };
    return parsed.kind === "folder" || parsed.kind === "doc";
  } catch {
    return false;
  } finally {
    closeSync(fd);
  }
}

function parseFlags(argv: string[]): {
  positionals: string[];
  flags: Record<string, string | boolean>;
  duplicates: string[];
} {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  const duplicates: string[] = [];
  const record = (key: string, val: string | boolean) => {
    if (Object.hasOwn(flags, key)) {
      duplicates.push(key);
    }
    flags[key] = val;
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const body = arg.slice(2);
      const eq = body.indexOf("=");
      if (eq !== -1) {
        record(body.slice(0, eq), body.slice(eq + 1));
      } else {
        const key = body;
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("--")) {
          record(key, next);
          i++;
        } else {
          record(key, true);
        }
      }
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags, duplicates };
}

function parseStrictBoolFlag(flags: Record<string, string | boolean>, name: string): boolean {
  const v = flags[name];
  if (v === undefined) return false;
  if (typeof v === "boolean") return v;
  const norm = v.trim().toLowerCase();
  if (norm === "true" || norm === "1") return true;
  if (norm === "false" || norm === "0") return false;
  throw new Error(`Invalid boolean value '${v}' for --${name}; expected true/false (or omit value)`);
}

const GC_BLOBS_VALUE_FLAGS = new Set([
  "older-than-hours",
  "storage",
  "db",
  "pg-url",
  "pg-schema",
  "s3-endpoint",
  "s3-bucket",
  "s3-region",
  "s3-access-key",
  "s3-secret-key",
  "s3-prefix",
  "s3-force-path-style",
]);

const GC_BLOBS_ALLOWED_FLAGS = new Set([
  "offline",
  "dry-run",
  "allow-empty-db",
  "json",
  ...GC_BLOBS_VALUE_FLAGS,
]);

function parseGcOlderThanHours(flags: Record<string, string | boolean>): number {
  const raw = flags["older-than-hours"];
  if (raw === undefined) return 24;
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new Error("--older-than-hours requires a non-empty non-negative number");
  }
  const trimmed = raw.trim();
  if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(trimmed)) {
    throw new Error(`Invalid --older-than-hours value '${raw}'; expected a non-negative finite number`);
  }
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`Invalid --older-than-hours value '${raw}'; expected a non-negative finite number`);
  }
  return n;
}

function assertInitializedSqliteForGc(dbPath: string): void {
  if (dbPath === ":memory:") {
    throw new Error("Refusing to run gc-blobs against an in-memory SQLite database");
  }
  if (!existsSync(dbPath)) {
    throw new Error(`Refusing to run gc-blobs: SQLite database does not exist at '${dbPath}'`);
  }
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    const rows = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('entries', 'files', 'snapshots')")
      .all() as Array<{ name: string }>;
    const found = new Set(rows.map((r) => r.name));
    for (const req of ["entries", "files", "snapshots"]) {
      if (!found.has(req)) {
        throw new Error(
          `Refusing to run gc-blobs: SQLite database '${dbPath}' is not an initialized Vellum/Folio database (missing table '${req}')`,
        );
      }
    }
  } finally {
    db.close();
  }
}

function reqFlag(flags: Record<string, string | boolean>, name: string): string {
  const v = flags[name];
  if (typeof v !== "string" || v.length === 0) {
    throw new Error(`Missing required flag --${name}`);
  }
  return v;
}

function assertNoSymlinkInPath(targetPath: string): boolean {
  const abs = resolve(targetPath);
  const { root } = parse(abs);
  const rel = abs.slice(root.length);
  const parts = rel.split(sep).filter(Boolean);

  let current = root;
  let leafExists = true;
  for (let i = 0; i < parts.length; i++) {
    current = join(current, parts[i]);
    try {
      const st = lstatSync(current);
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing to export through symlink path component '${current}'`);
      }
      if (!st.isDirectory()) {
        throw new Error(`Refusing to export through non-directory path component '${current}'`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        leafExists = false;
        break;
      }
      throw err;
    }
  }
  return leafExists;
}

async function main() {
  const argv = process.argv.slice(2);
  const { positionals, flags, duplicates } = parseFlags(argv);
  const cmd = positionals[0];
  const sub = positionals[1];
  const asJson = Boolean(flags["json"]);

  if (cmd === "asset") {
    await runAssetCommand(sub, positionals, flags, asJson);
    return;
  }

  const dryRunFlag = parseStrictBoolFlag(flags, "dry-run");
  if (cmd === "gc-blobs") {
    if (positionals.length > 1) {
      throw new Error(`Unexpected positional argument '${positionals[1]}' for gc-blobs`);
    }
    if (duplicates.length > 0) {
      throw new Error(`Duplicate flag '--${duplicates[0]}' is not allowed for gc-blobs`);
    }
    for (const [k, v] of Object.entries(flags)) {
      if (!GC_BLOBS_ALLOWED_FLAGS.has(k)) {
        throw new Error(`Unknown flag '--${k}' for gc-blobs`);
      }
      if (GC_BLOBS_VALUE_FLAGS.has(k) && (typeof v !== "string" || v.trim().length === 0)) {
        throw new Error(`Flag '--${k}' requires a non-empty value`);
      }
      if (k === "s3-prefix" && typeof v === "string" && v.trim().replace(/^\/+|\/+$/g, "").length === 0) {
        throw new Error("Flag '--s3-prefix' must not normalize to an empty prefix (e.g. '/' or '///')");
      }
    }
    // Validate strict flags before resolving storage/S3 or opening DB
    const offlineConfirmed = parseStrictBoolFlag(flags, "offline");
    parseStrictBoolFlag(flags, "allow-empty-db");
    parseStrictBoolFlag(flags, "json");
    parseGcOlderThanHours(flags);
    if (!dryRunFlag && !offlineConfirmed) {
      throw new Error(
        "gc-blobs requires --offline (quiesced writers) when deleting objects, or pass --dry-run to inspect candidates safely",
      );
    }
  }

  const storage = resolveFolioStorageConfig(argv);
  if (cmd === "migrate-templates") {
    if (duplicates.length || positionals.length > 1 || Object.keys(flags).some(k =>
      !["storage", "db", "pg-url", "pg-schema", "offline", "dry-run", "json"].includes(k))) {
      throw new Error("Invalid migrate-templates arguments");
    }
    if (!dryRunFlag && !parseStrictBoolFlag(flags, "offline")) {
      throw new Error("Stop writers and specify --offline, or inspect with --dry-run");
    }
    console.log(JSON.stringify(await migrateTemplates(storage, dryRunFlag)));
    return;
  }
  const blobCfg = resolveFolioBlobConfig(argv);
  const isMigrationCmd = cmd === "migrate-legacy-sqlite" || cmd === "migrate-docstore" || cmd === "migrate-memory";

  if (cmd === "gc-blobs") {
    if (!blobCfg) {
      throw new Error("gc-blobs requires S3 configuration (FOLIO_S3_ENDPOINT, FOLIO_S3_BUCKET, FOLIO_S3_ACCESS_KEY, FOLIO_S3_SECRET_KEY)");
    }
    if (storage.driver === "sqlite") {
      assertInitializedSqliteForGc(storage.path);
    }
  }
  const maxBodyFlag = typeof flags["max-body-bytes"] === "string" ? Number(flags["max-body-bytes"]) : undefined;

  let migrationMaxBytes: number | undefined;
  if (maxBodyFlag && Number.isInteger(maxBodyFlag) && maxBodyFlag > 0) {
    migrationMaxBytes = maxBodyFlag;
  } else if (isMigrationCmd) {
    let sourceMax = 0;
    if (cmd === "migrate-legacy-sqlite" && typeof flags["input"] === "string") {
      sourceMax = inspectLegacySqlite(flags["input"]).maxBodyBytes;
    }
    migrationMaxBytes = Math.max(
      16 * 1024 * 1024,
      Number(process.env.FOLIO_MAX_FILE_BYTES ?? 1024 * 1024),
      sourceMax + 1024,
    );
  }

  const s3Store = blobCfg ? new S3BlobStore(blobCfg) : undefined;
  const vellum = await openFolioVellum(storage, {
    ...(migrationMaxBytes !== undefined ? { maxBodyBytes: migrationMaxBytes } : {}),
    ...(s3Store ? { blobs: s3Store } : {}),
    skipAutoUpgrade: dryRunFlag && isMigrationCmd,
  });
  const auth = new TokenAuth(vellum);
  const service = new FolioService(vellum);

  try {
    if (cmd === "token" && sub === "issue") {
      const tenant = reqFlag(flags, "tenant");
      const actor = reqFlag(flags, "actor");
      const scope = reqFlag(flags, "scope") as TokenScope;
      const ttl = typeof flags["ttl"] === "string" ? flags["ttl"] : undefined;
      const label = typeof flags["label"] === "string" ? flags["label"] : "";

      const { token, record } = await auth.issue({ tenant, actor, scope, ttl, label });
      const out = {
        id: record.id,
        token,
        tenant: record.tenant,
        actor: record.actor,
        scope: record.scope,
        expires_at: record.expires_at,
        label: record.label,
      };
      console.log(asJson ? JSON.stringify(out) : `Issued token ${record.id}: ${token}`);
      return;
    }

    if (cmd === "token" && sub === "revoke") {
      const id = reqFlag(flags, "id");
      const revoked = await auth.revoke(id);
      if (!revoked) {
        throw new Error(`Token '${id}' not found or already revoked`);
      }
      console.log(asJson ? JSON.stringify({ id, revoked: true }) : `Revoked token ${id}`);
      return;
    }

    if (cmd === "token" && sub === "list") {
      const tenant = typeof flags["tenant"] === "string" ? flags["tenant"] : undefined;
      const tokens = await auth.list(tenant);
      console.log(asJson ? JSON.stringify({ tokens }) : JSON.stringify({ tokens }, null, 2));
      return;
    }

    if (cmd === "migrate-docstore") {
      const inputPath = reqFlag(flags, "input");
      const dryRun = Boolean(flags["dry-run"]);
      const report = isNdjsonFile(inputPath)
        ? await migrateDocstoreNdjsonFile(vellum, inputPath, { dryRun })
        : await migrateDocstoreExport(vellum, JSON.parse(readFileSync(inputPath, "utf8")) as DocstoreExportPayload, { dryRun });
      console.log(asJson ? JSON.stringify(report) : JSON.stringify(report, null, 2));
      return;
    }

    if (cmd === "migrate-memory") {
      const inputPath = reqFlag(flags, "input");
      const dryRun = Boolean(flags["dry-run"]);
      const report = await migrateMemoryNdjsonFile(vellum, inputPath, { dryRun });
      console.log(asJson ? JSON.stringify(report) : JSON.stringify(report, null, 2));
      return;
    }

    if (cmd === "migrate-legacy-sqlite") {
      const inputPath = reqFlag(flags, "input");
      const dryRun = Boolean(flags["dry-run"]);
      const skipExisting = Boolean(flags["skip-existing"]);
      const report = await vellum.importRows(readLegacyFolioSqliteRows(inputPath), { dryRun, skipExisting });
      const parity = dryRun ? null : await verifyLegacyMigrationParity(inputPath, vellum);
      const out = {
        ...report,
        verified_entries: parity?.verifiedEntries ?? 0,
        verified_files: parity?.verifiedFiles ?? 0,
        verified_snapshots: parity?.verifiedSnapshots ?? 0,
        verified_tokens: parity?.verifiedTokens ?? 0,
      };
      console.log(asJson ? JSON.stringify(out) : JSON.stringify(out, null, 2));
      return;
    }

    if (cmd === "gc-blobs") {
      if (!s3Store) {
        throw new Error("gc-blobs requires S3 configuration (FOLIO_S3_ENDPOINT, FOLIO_S3_BUCKET, FOLIO_S3_ACCESS_KEY, FOLIO_S3_SECRET_KEY)");
      }
      const offlineConfirmed = parseStrictBoolFlag(flags, "offline");
      const allowEmptyDb = parseStrictBoolFlag(flags, "allow-empty-db");
      if (!dryRunFlag && !offlineConfirmed) {
        throw new Error(
          "gc-blobs requires --offline (quiesced writers) when deleting objects, or pass --dry-run to inspect candidates safely",
        );
      }
      const hoursRaw = parseGcOlderThanHours(flags);
      const cutoffMs = Date.now() - hoursRaw * 3600 * 1000;
      const referenced = await vellum.listReferencedBlobKeys();
      let scanned = 0;
      let deleted = 0;
      let skippedRecent = 0;
      let skippedUnmanaged = 0;
      let skippedMissingTimestamp = 0;
      let skippedLiveOnRecheck = 0;
      const candidates: string[] = [];
      for await (const obj of s3Store.listKeys()) {
        scanned += 1;
        if (!isManagedBlobKey(obj.key)) {
          skippedUnmanaged += 1;
          continue;
        }
        if (referenced.has(obj.key)) continue;
        const mtimeMs = obj.lastModified ? Date.parse(obj.lastModified) : Number.NaN;
        if (!Number.isFinite(mtimeMs)) {
          skippedMissingTimestamp += 1;
          continue;
        }
        if (mtimeMs > cutoffMs) {
          skippedRecent += 1;
          continue;
        }
        candidates.push(obj.key);
      }
      if (!dryRunFlag && candidates.length > 0) {
        if (!allowEmptyDb) {
          const digests = await vellum.computeDigests();
          if (digests.entries === 0 && digests.files === 0 && digests.snapshots === 0) {
            throw new Error(
              "Refusing to delete S3 objects against an empty database (0 entries/files/snapshots); verify --db / --pg-url / --pg-schema or pass --allow-empty-db",
            );
          }
        }
        for (const key of candidates) {
          // Re-verify live DB references immediately before each S3 DELETE to guard against late references
          const latestReferenced = await vellum.listReferencedBlobKeys();
          if (latestReferenced.has(key)) {
            skippedLiveOnRecheck += 1;
            continue;
          }
          await s3Store.delete(key);
          deleted += 1;
        }
      }
      const report = {
        ok: true,
        dry_run: dryRunFlag,
        offline: offlineConfirmed,
        older_than_hours: hoursRaw,
        referenced_keys: referenced.size,
        scanned_objects: scanned,
        orphan_candidates: candidates.length,
        skipped_unmanaged: skippedUnmanaged,
        skipped_missing_timestamp: skippedMissingTimestamp,
        skipped_recent: skippedRecent,
        skipped_live_on_recheck: skippedLiveOnRecheck,
        deleted_objects: deleted,
      };
      console.log(asJson ? JSON.stringify(report) : JSON.stringify(report, null, 2));
      return;
    }

    if (cmd === "rebuild-index") {
      const res = await vellum.rebuildSearchIndex();
      console.log(
        asJson
          ? JSON.stringify({ ok: true, indexed_files: res.indexedFiles })
          : `Rebuilt FTS index for ${res.indexedFiles} files`,
      );
      return;
    }

    if (cmd === "case" && sub === "list") {
      const tenant = typeof flags["tenant"] === "string" ? flags["tenant"] : "local";
      const kind = (typeof flags["kind"] === "string" ? flags["kind"] : "case") as CaseKindFilter;
      const includeArchived = Boolean(flags["include-archived"]);
      const res = await service.list(
        { tenant, actor: "cli", scope: "read" },
        { kind, include_archived: includeArchived, limit: 200 },
      );
      const cases = "cases" in res && res.cases ? res.cases : [];
      console.log(
        asJson
          ? JSON.stringify(res)
          : cases.map((c) => `${c.id}\t${c.kind}\t${c.archived ? "archived" : "active"}\t${c.updated_at}\t${c.title}`).join("\n"),
      );
      return;
    }

    if (cmd === "case" && sub === "show") {
      const tenant = typeof flags["tenant"] === "string" ? flags["tenant"] : "local";
      const caseId = reqFlag(flags, "id");
      const filename = typeof flags["file"] === "string" ? flags["file"] : "index.md";
      const actor = { tenant, actor: "cli", scope: "read" as const };
      const order: Array<"case" | "memory"> = caseId.startsWith("m-") ? ["memory", "case"] : ["case", "memory"];
      let file = null;
      for (const ns of order) {
        try {
          file = await vellum.entries(ns).readFile(actor, caseId, filename, {
            maxLines: Number.MAX_SAFE_INTEGER,
            maxBytes: Number.MAX_SAFE_INTEGER,
          });
          break;
        } catch {
          // try other namespace
        }
      }
      if (!file) throw new Error(`File ${tenant}/${caseId}/${filename} not found`);
      console.log(asJson ? JSON.stringify(file) : file.body);
      return;
    }

    if (cmd === "case" && sub === "export") {
      const tenant = typeof flags["tenant"] === "string" ? flags["tenant"] : "local";
      const caseId = reqFlag(flags, "id");
      const outDir = reqFlag(flags, "out");
      const actor = { tenant, actor: "cli", scope: "read" as const };
      const order: Array<"case" | "memory"> = caseId.startsWith("m-") ? ["memory", "case"] : ["case", "memory"];
      let foundNs: "case" | "memory" | null = null;
      for (const ns of order) {
        const entry = await vellum.entries(ns).getEntry(actor, caseId);
        if (entry) {
          foundNs = ns;
          break;
        }
      }
      if (!foundNs) throw new Error(`Case ${tenant}/${caseId} not found`);
      const metas = await vellum.entries(foundNs).listFiles(actor, caseId);

      const outDirExists = assertNoSymlinkInPath(outDir);
      if (!outDirExists) {
        mkdirSync(outDir, { recursive: true, mode: 0o700 });
        assertNoSymlinkInPath(outDir);
      }

      const openFlags = constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0);
      let fileIdx = 0;
      for (const m of metas) {
        fileIdx += 1;
        const target = join(outDir, m.filename);
        const parentDir = dirname(target);
        if (!assertNoSymlinkInPath(parentDir)) {
          mkdirSync(parentDir, { recursive: true, mode: 0o700 });
          assertNoSymlinkInPath(parentDir);
        }
        if (m.contentKind === "binary") {
          const bin = await vellum.entries(foundNs).readBinaryFile(actor, caseId, m.filename);
          const tmpTarget = join(parentDir, `.folio-export-${process.pid}-${Date.now()}-${fileIdx}.tmp`);
          const fd = openSync(tmpTarget, openFlags, 0o600);
          const reader = bin.stream.getReader();
          let fdClosed = false;
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              if (value) writeFileSync(fd, value);
            }
            closeSync(fd);
            fdClosed = true;
            // Atomic publish that fails with EEXIST if target already exists (never overwrites)
            linkSync(tmpTarget, target);
            unlinkSync(tmpTarget);
          } catch (err) {
            if (!fdClosed) {
              try {
                closeSync(fd);
              } catch {
                // Ignore close failure
              }
            }
            try {
              unlinkSync(tmpTarget);
            } catch {
              // Ignore cleanup failure
            }
            throw err;
          } finally {
            reader.releaseLock();
          }
        } else {
          const f = await vellum.entries(foundNs).readFile(actor, caseId, m.filename, {
            maxLines: Number.MAX_SAFE_INTEGER,
            maxBytes: Number.MAX_SAFE_INTEGER,
          });
          const fd = openSync(target, openFlags, 0o600);
          try {
            writeFileSync(fd, f.body, "utf8");
          } finally {
            closeSync(fd);
          }
        }
      }
      const res = { ok: true, case_id: caseId, exported_files: metas.length, out_dir: outDir };
      console.log(asJson ? JSON.stringify(res) : `Exported ${metas.length} files to ${outDir}`);
      return;
    }

    throw new Error(
      "Usage: folio-cli <token issue|token revoke|token list|asset put|asset get|gc-blobs|migrate-templates|migrate-docstore|migrate-memory|migrate-legacy-sqlite|rebuild-index|case list|case show|case export> [flags]",
    );
  } finally {
    await vellum.close();
  }
}

main().catch((err) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error(JSON.stringify({ code: "CLI_ERROR", message }));
  process.exit(1);
});
