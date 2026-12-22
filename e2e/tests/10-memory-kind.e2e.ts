import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getEnv, makeTempDbPath, uniq } from "./helpers/env.js";
import { FolioTestClient } from "./helpers/mcp-client.js";

describe("10. Single-file Memory Cards (kind='memory') & SessionStart Index", () => {
  const env = getEnv();
  let client: FolioTestClient;
  const stdioDb = env.transport === "stdio" ? makeTempDbPath("10-memory-") : undefined;

  beforeAll(async () => {
    client = await FolioTestClient.connect({ stdioDbPath: stdioDb, clientName: "e2e-10-memory" });
  });

  afterAll(async () => {
    await client?.close();
  });

  it("materializes archived Work, Memory and pre-template Empty policies once without changing revisions", async () => {
    const dbPath = makeTempDbPath("policies-");
    const seed = await FolioTestClient.connect({ transport: "stdio", stdioDbPath: dbPath });
    const ids: string[] = [];
    try {
      for (const template of ["work", "memory", "empty", "agent"]) {
        const { id } = await seed.callOk<{id: string}>("folio_create_case", {
          title: template, template, pinned: true, metadata: { keep: 42 },
        });
        ids.push(id);
        await seed.callOk("folio_update_case", { case_id: id, expected_revision: 1, archived: true });
      }
    } finally { await seed.close(); }
    const db = new DatabaseSync(dbPath);
    const rows = () => db.prepare("SELECT id, meta_json, revision, updated_at FROM entries ORDER BY id").all();
    try {
      db.exec("UPDATE entries SET meta_json=json_remove(meta_json,'$.template','$.fixed_files','$.file_rules') WHERE title IN ('work','memory')");
      db.exec("UPDATE entries SET meta_json=json_remove(meta_json,'$.template','$.fixed_files') WHERE title='empty'");
      const before = rows();
      const run = (flag: string) => JSON.parse(execFileSync("node", [
        env.stdioBin.replace(/index\.js$/, "cli.js"), "migrate-templates", "--storage", "sqlite", "--db", dbPath, flag,
      ], { encoding: "utf8" }));
      expect(run("--dry-run").pending).toBe(3);
      expect(rows()).toEqual(before);
      expect(run("--offline").changed).toBe(3);
      const after = rows();
      expect(run("--offline").changed).toBe(0);
      expect(rows()).toEqual(after);
      for (const [i, id] of ids.entries()) {
        const row = after.find(r => r.id === id)!;
        expect(row.revision).toBe(2);
        expect(row.updated_at).toBe(before.find(r => r.id === id)!.updated_at);
        const meta = JSON.parse(String(row.meta_json));
        expect(meta).toMatchObject({ template: ["work","memory","empty","agent"][i], fixed_files: i === 1, metadata: { keep: 42 }, pinned: true });
        expect(meta.file_rules).toEqual(i === 0 ? { "index.md": "protected", "history.md": "append_only", "golden-order.md": "append_only" }
          : i === 1 ? { "index.md": "protected" } : {});
      }
    } finally { db.close(); }
  });

  it("creates kind='memory' with m-* ID, single index.md only, blocks ledgers & extra files, and isolates default folio_list", async () => {
    const token = uniq("memfact");
    const mem = await client.callOk<{
      id: string;
      kind: string;
      title: string;
      description: string;
      pinned: boolean;
      archived: boolean;
      tags: string[];
      revision: number;
    }>("folio_create_case", {
      title: `service-fact-${token}`,
      kind: "memory",
      description: `One-line summary for ${token}`,
      pinned: true,
      tags: ["type:reference", "Infra"],
      index_body: `## Fact\n- Host ${token} listens on 127.0.0.1:5630\n`,
    });

    expect(mem.id.startsWith("m-")).toBe(true);
    expect(mem.kind).toBe("memory");
    expect(mem.description).toBe(`One-line summary for ${token}`);
    expect(mem.pinned).toBe(true);
    expect(mem.tags).toEqual(["type:reference", "infra"]);

    // folio_list(case_id) returns ONLY index.md (no golden-order.md or history.md)
    const detail = await client.callOk<{
      case: { id: string; kind: string; description: string; pinned: boolean };
      files: Array<{ filename: string }>;
    }>("folio_list", { case_id: mem.id });
    expect(detail.case.kind).toBe("memory");
    expect(detail.case.pinned).toBe(true);
    expect(detail.files.map((f) => f.filename)).toEqual(["index.md"]);

    // Default folio_list (kind='case') MUST NOT include memory cards
    const defaultList = await client.callOk<{ cases: Array<{ id: string }> }>("folio_list", { limit: 200 });
    expect(defaultList.cases.some((c) => c.id === mem.id)).toBe(false);

    // folio_list(kind='memory') MUST include the memory card
    const memList = await client.callOk<{ cases: Array<{ id: string; kind: string; pinned: boolean }> }>("folio_list", {
      kind: "memory",
      pinned: true,
      limit: 200,
    });
    expect(memList.cases.some((c) => c.id === mem.id && c.kind === "memory" && c.pinned)).toBe(true);

    // folio_search defaults to kind='all' and finds the memory card; kind='case' excludes it
    const searchAll = await client.callOk<{ hits: Array<{ case_id: string; kind: string }> }>("folio_search", { q: token });
    expect(searchAll.hits.some((h) => h.case_id === mem.id && h.kind === "memory")).toBe(true);
    const searchCaseOnly = await client.callOk<{ hits: Array<{ case_id: string }> }>("folio_search", {
      q: token,
      kind: "case",
    });
    expect(searchCaseOnly.hits.some((h) => h.case_id === mem.id)).toBe(false);

    // Single-file invariants: cannot add golden-order, history, or extra free docs
    const goErr = await client.callErr("folio_add_golden_order", {
      case_id: mem.id,
      title: "Nope",
      quote: "Should fail",
    });
    expect(goErr.code).toBe("INVALID_INPUT");

    const histErr = await client.callErr("folio_append_history", {
      case_id: mem.id,
      title: "Nope",
      body: "Should fail",
    });
    expect(histErr.code).toBe("INVALID_INPUT");

    const extraDocErr = await client.callErr("folio_write_doc", {
      case_id: mem.id,
      filename: "notes.md",
      body: "not allowed",
    });
    expect(extraDocErr.code).toBe("INVALID_INPUT");

    // Can update index.md via edit_doc and metadata (description/pinned) via update_case
    const edited = await client.callOk<{ revision: number }>("folio_edit_doc", {
      case_id: mem.id,
      filename: "index.md",
      expected_revision: 1,
      edits: [{ old: "127.0.0.1:5630", new: "127.0.0.1:5631" }],
    });
    expect(edited.revision).toBe(2);

    // Historical revision 1 is preserved automatically in file_snapshots
    const rev1 = await client.callOk<{ body: string; revision: number }>("folio_read", {
      case_id: mem.id,
      at_revision: 1,
    });
    expect(rev1.revision).toBe(1);
    expect(rev1.body).toContain("127.0.0.1:5630");

    // Verify HTTP /v1/memory/index & /v1/memory/index.md when running over HTTP
    if (env.transport === "http") {
      const headers = { Authorization: `Bearer ${env.tokenAWrite}` };
      const resJson = await fetch(`${env.baseUrl}/v1/memory/index`, { headers });
      expect(resJson.status).toBe(200);
      const payload = (await resJson.json()) as {
        hookSpecificOutput: { hookEventName: string; additionalContext: string };
      };
      expect(payload.hookSpecificOutput.hookEventName).toBe("SessionStart");
      expect(payload.hookSpecificOutput.additionalContext).toContain(`[${mem.id}]`);
      expect(payload.hookSpecificOutput.additionalContext).toContain(`One-line summary for ${token}`);

      const resMd = await fetch(`${env.baseUrl}/v1/memory/index.md`, { headers });
      expect(resMd.status).toBe(200);
      const mdText = await resMd.text();
      expect(mdText).toContain(`[${mem.id}]`);

      // Tenant B MUST NOT see Tenant A's pinned memory card
      if (env.tokenBWrite) {
        const resB = await fetch(`${env.baseUrl}/v1/memory/index.md`, {
          headers: { Authorization: `Bearer ${env.tokenBWrite}` },
        });
        expect(resB.status).toBe(200);
        const mdB = await resB.text();
        expect(mdB).not.toContain(`[${mem.id}]`);
      }

      // Unauthenticated request MUST be rejected with 401
      const resUnauth = await fetch(`${env.baseUrl}/v1/memory/index`);
      expect(resUnauth.status).toBe(401);
    }

    // Verify kind='all' multi-page cursor pagination works across Case + Memory namespaces
    const pageTag = uniq("allpage").toLowerCase();
    const cAll = await client.callOk<{ id: string }>("folio_create_case", {
      title: `TitleOnlySearchMarker${pageTag}`,
      tags: [pageTag],
      index_body: "# Cover without marker\n",
    });
    const mAll = await client.callOk<{ id: string }>("folio_create_case", {
      title: `MemAll ${pageTag}`,
      kind: "memory",
      tags: [pageTag],
      index_body: "memory body\n",
    });
    const p1 = await client.callOk<{ cases: Array<{ id: string }>; next_cursor: string | null }>("folio_list", {
      kind: "all",
      tag: pageTag,
      limit: 1,
    });
    expect(p1.cases).toHaveLength(1);
    expect(p1.next_cursor).toBeTruthy();
    const p2 = await client.callOk<{ cases: Array<{ id: string }>; next_cursor: string | null }>("folio_list", {
      kind: "all",
      tag: pageTag,
      limit: 1,
      cursor: p1.next_cursor!,
    });
    expect(p2.cases).toHaveLength(1);
    expect(p2.next_cursor).toBeNull();
    expect(new Set([p1.cases[0].id, p2.cases[0].id])).toEqual(new Set([cAll.id, mAll.id]));

    // Title-only search must NEVER return empty (lines=0) ledger files
    const titleHits = await client.callOk<{ hits: Array<{ filename: string; lines: number }> }>("folio_search", {
      q: `TitleOnlySearchMarker${pageTag}`,
      case_id: cAll.id,
    });
    expect(titleHits.hits.every((h) => h.lines > 0)).toBe(true);

    // Unpin & archive cleanup
    const updated = await client.callOk<{ revision: number; pinned: boolean; archived: boolean }>("folio_update_case", {
      case_id: mem.id,
      expected_revision: 1,
      pinned: false,
      archived: true,
      description: "Archived summary",
    });
    expect(updated.revision).toBe(2);
    expect(updated.pinned).toBe(false);
    expect(updated.archived).toBe(true);
  });

  it("upgrades a legacy pre-v1.1 SQLite DB seamlessly and migrates docstore memory NDJSON via CLI", async () => {
    const dbPath = makeTempDbPath("10-legacy-upgrade-");
    const cliBin = env.stdioBin.replace(/index\.js$/, "cli.js");

    // Create a pre-v1.1 `cases` table without kind/description/pinned
    const rawDb = new DatabaseSync(dbPath);
    rawDb.exec(`
      CREATE TABLE cases (
        tenant TEXT NOT NULL,
        id TEXT NOT NULL,
        title TEXT NOT NULL,
        archived INTEGER NOT NULL DEFAULT 0,
        tags_json TEXT NOT NULL DEFAULT '[]',
        revision INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        created_by TEXT NOT NULL,
        updated_by TEXT NOT NULL,
        PRIMARY KEY (tenant, id)
      );
      INSERT INTO cases VALUES ('local', 'c-legacy01', 'Legacy Case', 0, '[]', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 'alice', 'alice');
    `);
    rawDb.close();

    const ndjsonPath = `${dbPath}.ndjson`;
    const lines = [
      JSON.stringify({
        kind: "memory_card",
        id: "m-abc123",
        tenant: "local",
        title: "sample-pinned-card",
        status: "active",
        tags: ["infra"],
        revision: 2,
        created_at: "2026-07-01T00:00:00.000Z",
        updated_at: "2026-12-01T00:00:00.000Z",
        created_by: "import",
        updated_by: "codex",
        meta: { description: "Pinned fact summary", type: "reference", pinned: true },
        body: "## Fact\n- Revision 2 body\n",
      }),
      JSON.stringify({
        kind: "memory_card",
        id: "m-dep456",
        tenant: "local",
        title: "old-deprecated-card",
        status: "deprecated",
        tags: [],
        revision: 1,
        created_at: "2026-06-01T00:00:00.000Z",
        updated_at: "2026-06-02T00:00:00.000Z",
        meta: { description: "Old fact", type: "project", pinned: false },
        body: "## Fact\n- Superseded\n",
      }),
      JSON.stringify({
        kind: "memory_version",
        doc_id: "m-abc123",
        tenant: "local",
        revision: 1,
        actor: "import",
        at: "2026-07-01T00:00:00.000Z",
        snapshot: { body: "## Fact\n- Revision 1 body\n" },
      }),
    ];
    writeFileSync(ndjsonPath, `${lines.join("\n")}\n`, "utf8");

    // Run migrate-memory via production CLI binary (black-box!)
    const out1 = execFileSync("node", [cliBin, "migrate-memory", "--db", dbPath, "--input", ndjsonPath, "--json"], {
      encoding: "utf8",
    });
    const report1 = JSON.parse(out1) as { cards_imported: number; cards_skipped: number; snapshots_imported: number };
    expect(report1.cards_imported).toBe(2);
    expect(report1.snapshots_imported).toBe(1);

    // Idempotent second run skips both
    const out2 = execFileSync("node", [cliBin, "migrate-memory", "--db", dbPath, "--input", ndjsonPath, "--json"], {
      encoding: "utf8",
    });
    const report2 = JSON.parse(out2) as { cards_imported: number; cards_skipped: number };
    expect(report2.cards_imported).toBe(0);
    expect(report2.cards_skipped).toBe(2);

    // Verify migrated DB through real stdio MCP client
    const migClient = await FolioTestClient.connect({
      transport: "stdio",
      stdioDbPath: dbPath,
      clientName: "e2e-10-migrated",
    });
    try {
      const legacyCases = await migClient.callOk<{ cases: Array<{ id: string; kind: string }> }>("folio_list", {});
      expect(legacyCases.cases.map((c) => c.id)).toEqual(["c-legacy01"]);

      const mems = await migClient.callOk<{ cases: Array<{ id: string; pinned: boolean; description: string }> }>(
        "folio_list",
        { kind: "memory" },
      );
      expect(mems.cases.map((c) => c.id)).toEqual(["m-abc123"]);
      expect(mems.cases[0].pinned).toBe(true);
      expect(mems.cases[0].description).toBe("Pinned fact summary");

      const rev1 = await migClient.callOk<{ body: string; revision: number }>("folio_read", {
        case_id: "m-abc123",
        at_revision: 1,
      });
      expect(rev1.revision).toBe(1);
      expect(rev1.body).toContain("Revision 1 body");

      const searchHit = await migClient.callOk<{ hits: Array<{ case_id: string; kind: string }> }>("folio_search", {
        q: "Revision 2 body",
      });
      expect(searchHit.hits.some((h) => h.case_id === "m-abc123" && h.kind === "memory")).toBe(true);
    } finally {
      await migClient.close();
    }
  });
});
