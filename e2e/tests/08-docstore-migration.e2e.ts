import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getEnv } from "./helpers/env.js";
import { FolioTestClient } from "./helpers/mcp-client.js";

interface ExportFolder {
  id: string;
  tenant: string;
  title: string;
  status: "active" | "paused" | "completed" | "archived";
  tags: string[];
  revision: number;
  created_at: string;
  updated_at: string;
  created_by: string;
  updated_by: string;
  body: string;
}

interface ExportDoc {
  folder_id: string;
  tenant: string;
  title: string;
  revision: number;
  created_at: string;
  updated_at: string;
  created_by: string;
  updated_by: string;
  body: string;
}

interface DocstoreExport {
  folders: ExportFolder[];
  docs: ExportDoc[];
}

interface MigrationReport {
  dry_run: boolean;
  cases_imported: number;
  cases_skipped: number;
  files_imported: number;
  path_mappings: Array<{ case_id: string; old_path: string; new_filename: string }>;
}

const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

/** Strip line-number prefixes (e.g. "1: " or "   1 | ") if present when verifying migrated content. */
function stripLineNumbers(numberedBody: string): string {
  const lines = numberedBody.split("\n");
  if (lines.every((l) => /^\s*\d+[:|\t]\s?/.test(l) || l === "")) {
    return lines.map((l) => l.replace(/^\s*\d+[:|\t]\s?/, "")).join("\n");
  }
  return numberedBody;
}

describe("08. Docstore -> Folio Full-Fidelity Migration E2E (Docker)", () => {
  const env = getEnv();
  let fixture: DocstoreExport;
  let pass1: MigrationReport;
  let pass2: MigrationReport;
  let personalClient: FolioTestClient;
  let companyClient: FolioTestClient;

  beforeAll(async () => {
    fixture = JSON.parse(readFileSync(env.migrationFixture, "utf8")) as DocstoreExport;
    pass1 = JSON.parse(readFileSync(env.migrationReport, "utf8")) as MigrationReport;
    pass2 = JSON.parse(readFileSync(`${env.stateDir}/migration-report-pass2.json`, "utf8")) as MigrationReport;

    [personalClient, companyClient] = await Promise.all([
      FolioTestClient.connect({ transport: "http", token: env.tokenAWrite, clientName: "e2e-08-personal" }),
      FolioTestClient.connect({ transport: "http", token: env.tokenBWrite, clientName: "e2e-08-company" }),
    ]);
  });

  afterAll(async () => {
    await Promise.all([personalClient?.close(), companyClient?.close()]);
  });

  it("verifies migration counts, idempotent second pass, preserved wf-* IDs, status->archived mapping, and original timestamps", async () => {
    expect(pass1.dry_run).toBe(false);
    expect(pass1.cases_imported).toBe(fixture.folders.length);
    expect(pass1.cases_skipped).toBe(0);
    // Re-running migration on the same export must be idempotent (0 new cases, all skipped)
    expect(pass2.cases_imported).toBe(0);
    expect(pass2.cases_skipped).toBe(fixture.folders.length);

    // Personal tenant: 4 Cases total (2 active/paused visible by default, 2 completed/archived hidden)
    const defaultPersonal = await personalClient.callOk<{
      cases: Array<{ id: string; archived: boolean; updated_at: string; tags: string[] }>;
    }>("folio_list", { limit: 50 });
    expect(defaultPersonal.cases.map((c) => c.id).sort()).toEqual(["wf-aa1001", "wf-cc3003"]);

    const allPersonal = await personalClient.callOk<{
      cases: Array<{ id: string; archived: boolean; created_at: string; updated_at: string; tags: string[] }>;
    }>("folio_list", { include_archived: true, limit: 50 });
    expect(allPersonal.cases.map((c) => c.id).sort()).toEqual([
      "wf-aa1001",
      "wf-bb2002",
      "wf-cc3003",
      "wf-dd4004",
    ]);

    const byId = new Map(allPersonal.cases.map((c) => [c.id, c]));
    // active -> false, paused -> false, completed -> true, archived -> true
    expect(byId.get("wf-aa1001")!.archived).toBe(false);
    expect(byId.get("wf-cc3003")!.archived).toBe(false);
    expect(byId.get("wf-bb2002")!.archived).toBe(true);
    expect(byId.get("wf-dd4004")!.archived).toBe(true);

    // Historical timestamps MUST be preserved verbatim (not overwritten with migration time)
    for (const src of fixture.folders.filter((f) => f.tenant === "personal")) {
      const migrated = byId.get(src.id)!;
      expect(migrated.updated_at).toBe(src.updated_at);
    }

    // Tags lowercased and deduplicated
    expect([...byId.get("wf-aa1001")!.tags].sort()).toEqual(["folio", "mcp", "open-source"]);
  });

  it("flattens nested '/' paths without losing colliding filenames and preserves exact byte content including >8 KiB historical index", async () => {
    // 1) Check >8 KiB historical index.md in wf-dd4004 survived intact
    const srcLarge = fixture.folders.find((f) => f.id === "wf-dd4004")!;
    expect(Buffer.byteLength(srcLarge.body, "utf8")).toBeGreaterThan(8192);

    const migLarge = await personalClient.callOk<{ bytes: number; body: string }>("folio_read", {
      case_id: "wf-dd4004",
      filename: "index.md",
      start_line: 1,
      end_line: 400,
    });
    expect(migLarge.bytes).toBe(Buffer.byteLength(srcLarge.body, "utf8"));
    expect(sha256(stripLineNumbers(migLarge.body))).toBe(sha256(srcLarge.body));

    // 2) Check wf-aa1001 files: index.md + 6 migrated docs = 7 flat files, none containing '/'
    const filesRes = await personalClient.callOk<{ files: Array<{ filename: string; bytes: number }> }>(
      "folio_list",
      { case_id: "wf-aa1001" },
    );
    expect(filesRes.files).toHaveLength(7);
    expect((await personalClient.callErr("folio_delete_doc", {
      case_id: "wf-aa1001", filename: "index.md", expected_revision: 1,
    })).code).toBe("PROTECTED_FILE");
    expect((await personalClient.callErr("folio_write_doc", {
      case_id: "wf-aa1001", filename: "history.md", body: "blocked",
    })).code).toBe("APPEND_ONLY");
    for (const f of filesRes.files) {
      expect(f.filename).not.toContain("/");
    }

    // Verify path_mappings recorded flattened paths, disambiguated collision between
    // `artifacts/metrics-report.md` and `artifacts__metrics-report.md`, AND disambiguated flat `index.md`
    expect(pass1.path_mappings.some((m) => m.old_path === "artifacts/metrics-report.md")).toBe(true);
    expect(pass1.path_mappings.some((m) => m.old_path === "中文目录/session-01/log.md")).toBe(true);
    expect(pass1.path_mappings.some((m) => m.case_id === "wf-aa1001" && m.old_path === "index.md" && m.new_filename !== "index.md")).toBe(true);

    // Every source doc body SHA-256 must match exactly one migrated file in wf-aa1001,
    // AND index.md specifically MUST remain the original folder cover (never overwritten by flat doc index.md).
    const migratedHashes = new Set<string>();
    let migratedCoverHash = "";
    for (const f of filesRes.files) {
      const read = await personalClient.callOk<{ body: string }>("folio_read", {
        case_id: "wf-aa1001",
        filename: f.filename,
        start_line: 1,
        end_line: 400,
      });
      const h = sha256(stripLineNumbers(read.body));
      migratedHashes.add(h);
      if (f.filename === "index.md") migratedCoverHash = h;
    }

    const srcAaFolder = fixture.folders.find((f) => f.id === "wf-aa1001")!;
    expect(migratedCoverHash).toBe(sha256(srcAaFolder.body));
    expect(migratedHashes.has(sha256(srcAaFolder.body))).toBe(true);
    for (const doc of fixture.docs.filter((d) => d.folder_id === "wf-aa1001")) {
      expect(migratedHashes.has(sha256(doc.body)), `content mismatch for ${doc.title}`).toBe(true);
    }
  });

  it("preserves cross-tenant isolation, makes migrated Chinese content searchable, and continues ledger numbering from #8 and #4", async () => {
    // 1) Cross-tenant isolation: personal cannot see or search company-team's wf-ee5005
    const personalSearchSecret = await personalClient.callOk<{ hits: unknown[] }>("folio_search", {
      q: "量子纠缠密钥XYZ999",
      include_archived: true,
    });
    expect(personalSearchSecret.hits).toHaveLength(0);

    const companySearchSecret = await companyClient.callOk<{ hits: Array<{ case_id: string }> }>("folio_search", {
      q: "深海暗礁口令8848",
    });
    expect(companySearchSecret.hits.some((h) => h.case_id === "wf-ee5005")).toBe(true);

    // 2) Migrated Chinese keywords in flattened files & history.md are searchable
    for (const kw of ["青鸟检索关键词", "麒麟压测指标", "白泽日志片段"]) {
      const res = await personalClient.callOk<{ hits: Array<{ case_id: string }> }>("folio_search", {
        q: kw,
        case_id: "wf-aa1001",
      });
      expect(res.hits.length, `expected search hit for migrated keyword ${kw}`).toBeGreaterThan(0);
    }

    // 3) Continuing append-only ledgers on migrated wf-aa1001:
    //    - Referencing a missing sparse entry (#2 when only #1 and #7 exist) MUST fail with SUPERSEDES_NOT_FOUND
    const missingSup = await personalClient.callErr("folio_add_golden_order", {
      case_id: "wf-aa1001",
      title: "引用空洞编号",
      quote: "只存在 #1 和 #7，引用 #2 必须报错",
      supersedes: [2],
    });
    expect(missingSup.code).toBe("SUPERSEDES_NOT_FOUND");

    //    - Valid continuation MUST continue from max existing (#7 -> #8, #3 -> #4)
    const go8 = await personalClient.callOk<{ entry: number }>("folio_add_golden_order", {
      case_id: "wf-aa1001",
      title: "迁移后新增原则",
      quote: "迁移后编号绝不能重置回 #1",
      supersedes: [7],
    });
    expect(go8.entry).toBe(8);

    const hist4 = await personalClient.callOk<{ entry: number }>("folio_append_history", {
      case_id: "wf-aa1001",
      title: "迁移完成首条记录",
      body: "确认历史编号续接为 #4。",
    });
    expect(hist4.entry).toBe(4);
  });
});
