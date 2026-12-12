#!/usr/bin/env node
import { closeSync, constants, lstatSync, mkdirSync, openSync, readFileSync, readSync, writeFileSync } from "node:fs";
import { join, parse, resolve, sep } from "node:path";
import { TokenAuth } from "./auth.js";
import { migrateDocstoreExport, migrateDocstoreNdjsonFile, type DocstoreExportPayload } from "./migrate/docstore.js";
import {
  inspectLegacySqlite,
  readLegacyFolioSqliteRows,
  verifyLegacyMigrationParity,
} from "./migrate/legacy-sqlite.js";
import { migrateMemoryNdjsonFile } from "./migrate/memory.js";
import { FolioService } from "./service.js";
import { openFolioVellum, resolveFolioStorageConfig } from "./storage.js";
import type { CaseKindFilter, TokenScope } from "./types.js";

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

function parseFlags(argv: string[]): { positionals: string[]; flags: Record<string, string | boolean> } {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags };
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
  const { positionals, flags } = parseFlags(argv);
  const cmd = positionals[0];
  const sub = positionals[1];
  const asJson = Boolean(flags["json"]);

  const storage = resolveFolioStorageConfig(argv);
  const dryRunFlag = Boolean(flags["dry-run"]);
  const isMigrationCmd = cmd === "migrate-legacy-sqlite" || cmd === "migrate-docstore" || cmd === "migrate-memory";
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

  const vellum = await openFolioVellum(storage, {
    ...(migrationMaxBytes !== undefined ? { maxBodyBytes: migrationMaxBytes } : {}),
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
      for (const m of metas) {
        const f = await vellum.entries(foundNs).readFile(actor, caseId, m.filename, {
          maxLines: Number.MAX_SAFE_INTEGER,
          maxBytes: Number.MAX_SAFE_INTEGER,
        });
        const target = join(outDir, f.filename);
        const fd = openSync(target, openFlags, 0o600);
        try {
          writeFileSync(fd, f.body, "utf8");
        } finally {
          closeSync(fd);
        }
      }
      const res = { ok: true, case_id: caseId, exported_files: metas.length, out_dir: outDir };
      console.log(asJson ? JSON.stringify(res) : `Exported ${metas.length} files to ${outDir}`);
      return;
    }

    throw new Error(
      "Usage: folio-cli <token issue|token revoke|token list|migrate-docstore|migrate-memory|migrate-legacy-sqlite|rebuild-index|case list|case show|case export> [flags]",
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
