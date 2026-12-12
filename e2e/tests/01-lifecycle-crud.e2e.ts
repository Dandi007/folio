import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getEnv, makeTempDbPath, uniq } from "./helpers/env.js";
import {
  extractCurrentRevision,
  extractMatchingLines,
  FolioTestClient,
} from "./helpers/mcp-client.js";

describe("01. Case & File Lifecycle CRUD (black-box E2E)", () => {
  let client: FolioTestClient;
  const stdioDb = getEnv().transport === "stdio" ? makeTempDbPath("01-crud-") : undefined;

  beforeAll(async () => {
    client = await FolioTestClient.connect({ stdioDbPath: stdioDb, clientName: "e2e-01-crud" });
  });

  afterAll(async () => {
    await client?.close();
  });

  it("creates a Case with normalized tags, scaffolds 3 first-class files, and updates Case metadata independently of index.md revision", async () => {
    const title = `CRUD Lifecycle ${uniq("case")}`;
    const created = await client.callOk<{
      id: string;
      title: string;
      archived: boolean;
      tags: string[];
      revision: number;
      created_at: string;
      updated_at: string;
    }>("folio_create_case", {
      title,
      tags: ["Backend", "MCP", "mcp", "Folio"],
    });

    expect(created.id).toBeTruthy();
    expect(created.title).toBe(title);
    expect(created.archived).toBe(false);
    expect(created.revision).toBe(1);
    expect([...created.tags].sort()).toEqual(["backend", "folio", "mcp"]);

    // List files inside Case: must contain Case metadata and exactly the 3 first-class files
    const listed = await client.callOk<{
      case_id: string;
      case: {
        id: string;
        title: string;
        archived: boolean;
        tags: string[];
        revision: number;
        created_at: string;
        updated_at: string;
        created_by: string;
        updated_by: string;
      };
      files: Array<{ filename: string; revision: number; lines: number; bytes: number; updated_at: string }>;
    }>("folio_list", { case_id: created.id });

    expect(listed.case_id).toBe(created.id);
    expect(listed.case.id).toBe(created.id);
    expect(listed.case.title).toBe(title);
    expect(listed.case.archived).toBe(false);
    expect(listed.case.revision).toBe(1);
    expect([...listed.case.tags].sort()).toEqual(["backend", "folio", "mcp"]);
    expect(listed.case.created_at).toBe(created.created_at);
    expect(listed.case.updated_at).toBe(created.updated_at);
    expect(listed.case.created_by).toBeTruthy();
    expect(listed.case.updated_by).toBeTruthy();

    const names = listed.files.map((f) => f.filename).sort();
    expect(names).toEqual(["golden-order.md", "history.md", "index.md"]);
    const indexFile = listed.files.find((f) => f.filename === "index.md")!;
    expect(indexFile.revision).toBe(1);

    // Default folio_read without filename reads index.md
    const indexRead = await client.callOk<{
      filename: string;
      revision: number;
      body: string;
      total_lines: number;
      has_more: boolean;
    }>("folio_read", { case_id: created.id });
    expect(indexRead.filename).toBe("index.md");
    expect(indexRead.revision).toBe(1);

    // Update Case metadata -> Case revision increments to 2, index.md revision stays 1
    const updatedCase = await client.callOk<{
      id: string;
      title: string;
      tags: string[];
      revision: number;
    }>("folio_update_case", {
      case_id: created.id,
      expected_revision: listed.case.revision,
      title: `${title} (renamed)`,
      tags: ["Renamed", "RENAMED"],
    });
    expect(updatedCase.revision).toBe(2);
    expect(updatedCase.tags).toEqual(["renamed"]);

    // folio_list(case_id) reflects updated Case metadata directly (even after archiving)
    const archivedCase = await client.callOk<{
      revision: number;
      archived: boolean;
    }>("folio_update_case", {
      case_id: created.id,
      expected_revision: updatedCase.revision,
      archived: true,
    });
    expect(archivedCase.revision).toBe(3);
    expect(archivedCase.archived).toBe(true);

    const listedAfterUpdate = await client.callOk<{
      case: {
        id: string;
        title: string;
        archived: boolean;
        tags: string[];
        revision: number;
      };
    }>("folio_list", { case_id: created.id });
    expect(listedAfterUpdate.case.id).toBe(created.id);
    expect(listedAfterUpdate.case.title).toBe(`${title} (renamed)`);
    expect(listedAfterUpdate.case.archived).toBe(true);
    expect(listedAfterUpdate.case.tags).toEqual(["renamed"]);
    expect(listedAfterUpdate.case.revision).toBe(3);

    const indexAfterMetaUpdate = await client.callOk<{ revision: number }>("folio_read", {
      case_id: created.id,
    });
    expect(indexAfterMetaUpdate.revision).toBe(1);

    // Stale expected_revision on folio_update_case fails with REVISION_CONFLICT
    const staleErr = await client.callErr("folio_update_case", {
      case_id: created.id,
      expected_revision: 1,
      title: "stale title",
    });
    expect(staleErr.code).toBe("REVISION_CONFLICT");
    expect(extractCurrentRevision(staleErr)).toBe(3);
  });

  it("supports write, chained no-reread edits, atomic multi-edit rollback, and EDIT_AMBIGUOUS line numbers", async () => {
    const c = await client.callOk<{ id: string }>("folio_create_case", {
      title: `Edit Semantics ${uniq("case")}`,
    });

    const initialBody = [
      "# Design Doc",
      "alpha line",
      "duplicate token",
      "beta line",
      "duplicate token",
      "gamma line 🚀 中文",
    ].join("\n");

    const w1 = await client.callOk<{ revision: number; lines: number; bytes: number }>("folio_write_doc", {
      case_id: c.id,
      filename: "design-笔记.md",
      body: initialBody,
    });
    expect(w1.revision).toBe(1);
    expect(w1.lines).toBe(6);
    expect(w1.bytes).toBe(Buffer.byteLength(initialBody, "utf8"));

    // Attempting to create the same filename without expected_revision must fail (no silent overwrite)
    const overwriteNoRev = await client.callErr("folio_write_doc", {
      case_id: c.id,
      filename: "design-笔记.md",
      body: "oops overwrite",
    });
    expect(overwriteNoRev.code).toBe("REVISION_CONFLICT");
    expect(extractCurrentRevision(overwriteNoRev)).toBe(1);

    // Chained edits using returned revision without re-reading
    const e1 = await client.callOk<{ revision: number }>("folio_edit_doc", {
      case_id: c.id,
      filename: "design-笔记.md",
      expected_revision: w1.revision,
      edits: [{ old: "alpha line", new: "alpha line v2" }],
    });
    expect(e1.revision).toBe(2);

    const e2 = await client.callOk<{ revision: number }>("folio_edit_doc", {
      case_id: c.id,
      filename: "design-笔记.md",
      expected_revision: e1.revision,
      edits: [{ old: "gamma line 🚀 中文", new: "gamma line v2 🚀 中文" }],
    });
    expect(e2.revision).toBe(3);

    // Ambiguous edit must report exact 1-based matching line numbers (lines 3 and 5)
    const ambigErr = await client.callErr("folio_edit_doc", {
      case_id: c.id,
      filename: "design-笔记.md",
      expected_revision: e2.revision,
      edits: [{ old: "duplicate token", new: "replaced" }],
    });
    expect(ambigErr.code).toBe("EDIT_AMBIGUOUS");
    expect(extractMatchingLines(ambigErr)).toEqual([3, 5]);

    // Multi-edit atomicity: 1st edit valid, 2nd edit missing -> whole operation rejected, body & revision untouched
    const atomicErr = await client.callErr("folio_edit_doc", {
      case_id: c.id,
      filename: "design-笔记.md",
      expected_revision: e2.revision,
      edits: [
        { old: "beta line", new: "beta SHOULD NOT COMMIT" },
        { old: "non-existent-anchor-xyz", new: "never" },
      ],
    });
    expect(atomicErr.code).toBe("EDIT_NOT_FOUND");

    const afterFailedAtomic = await client.callOk<{ revision: number; body: string }>("folio_read", {
      case_id: c.id,
      filename: "design-笔记.md",
    });
    expect(afterFailedAtomic.revision).toBe(3);
    expect(afterFailedAtomic.body).toContain("beta line");
    expect(afterFailedAtomic.body).not.toContain("SHOULD NOT COMMIT");
  });

  it("supports line-range progressive reads, default truncation, version snapshots, free doc deletion, and recreate", async () => {
    const c = await client.callOk<{ id: string }>("folio_create_case", {
      title: `Snapshots & Ranges ${uniq("case")}`,
    });

    // Write a 550-line file to verify default 400-line truncation and line-range pagination
    const bigLines = Array.from({ length: 550 }, (_, i) => `row-${String(i + 1).padStart(3, "0")} content`);
    const wBig = await client.callOk<{ revision: number; lines: number }>("folio_write_doc", {
      case_id: c.id,
      filename: "large.md",
      body: bigLines.join("\n"),
    });
    expect(wBig.lines).toBe(550);

    const firstPage = await client.callOk<{
      total_lines: number;
      start_line: number;
      end_line: number;
      has_more: boolean;
      body: string;
    }>("folio_read", { case_id: c.id, filename: "large.md" });
    expect(firstPage.total_lines).toBe(550);
    expect(firstPage.start_line).toBe(1);
    expect(firstPage.end_line).toBeLessThanOrEqual(400);
    expect(firstPage.has_more).toBe(true);

    const tailPage = await client.callOk<{
      start_line: number;
      end_line: number;
      has_more: boolean;
      body: string;
    }>("folio_read", {
      case_id: c.id,
      filename: "large.md",
      start_line: 540,
      end_line: 550,
    });
    expect(tailPage.start_line).toBe(540);
    expect(tailPage.end_line).toBe(550);
    expect(tailPage.has_more).toBe(false);
    expect(tailPage.body).toContain("row-540");
    expect(tailPage.body).toContain("row-550");

    // Empty file and CRLF boundary
    const wEmpty = await client.callOk<{ revision: number; bytes: number }>("folio_write_doc", {
      case_id: c.id,
      filename: "empty.md",
      body: "",
    });
    expect(wEmpty.revision).toBe(1);
    expect(wEmpty.bytes).toBe(0);

    // Version snapshots + delete + snapshot read after delete + recreate
    const v1 = await client.callOk<{ revision: number }>("folio_write_doc", {
      case_id: c.id,
      filename: "ephemeral.md",
      body: "version-one-snapshot-token",
    });
    const v2 = await client.callOk<{ revision: number }>("folio_write_doc", {
      case_id: c.id,
      filename: "ephemeral.md",
      expected_revision: v1.revision,
      body: "version-two-snapshot-token",
    });
    expect(v2.revision).toBe(2);

    const snap1 = await client.callOk<{ revision: number; body: string }>("folio_read", {
      case_id: c.id,
      filename: "ephemeral.md",
      at_revision: 1,
    });
    expect(snap1.revision).toBe(1);
    expect(snap1.body).toContain("version-one-snapshot-token");

    // Delete with stale revision fails
    const delStale = await client.callErr("folio_delete_doc", {
      case_id: c.id,
      filename: "ephemeral.md",
      expected_revision: 1,
    });
    expect(delStale.code).toBe("REVISION_CONFLICT");

    // Delete with current revision succeeds
    await client.callOk("folio_delete_doc", {
      case_id: c.id,
      filename: "ephemeral.md",
      expected_revision: 2,
    });

    // Hidden from folio_list and default folio_read
    const filesAfterDel = await client.callOk<{ files: Array<{ filename: string }> }>("folio_list", {
      case_id: c.id,
    });
    expect(filesAfterDel.files.map((f) => f.filename)).not.toContain("ephemeral.md");

    const readAfterDel = await client.callErr("folio_read", {
      case_id: c.id,
      filename: "ephemeral.md",
    });
    expect(readAfterDel.code).toBe("NOT_FOUND");

    // Historical snapshot remains readable by at_revision even after delete
    const snapAfterDel = await client.callOk<{ body: string }>("folio_read", {
      case_id: c.id,
      filename: "ephemeral.md",
      at_revision: 2,
    });
    expect(snapAfterDel.body).toContain("version-two-snapshot-token");

    // Recreating same filename succeeds cleanly and refreshes created_by/created_at consistently with snapshot
    let creatorClient = client;
    let actor2Client: FolioTestClient | undefined;
    if (getEnv().transport === "http" && getEnv().tokenAActor2) {
      actor2Client = await FolioTestClient.connect({
        transport: "http",
        token: getEnv().tokenAActor2,
        clientName: "e2e-01-actor2-recreate",
      });
      creatorClient = actor2Client;
    }
    try {
      const recreated = await creatorClient.callOk<{ revision: number }>("folio_write_doc", {
        case_id: c.id,
        filename: "ephemeral.md",
        body: "reborn-file",
      });
      expect(recreated.revision).toBeGreaterThanOrEqual(1);
      const readReborn = await client.callOk<{
        body: string;
        revision: number;
        created_by: string;
        created_at: string;
      }>("folio_read", {
        case_id: c.id,
        filename: "ephemeral.md",
      });
      const readRebornSnap = await client.callOk<{
        body: string;
        revision: number;
        created_by: string;
        created_at: string;
      }>("folio_read", {
        case_id: c.id,
        filename: "ephemeral.md",
        at_revision: recreated.revision,
      });
      expect(readReborn.body).toContain("reborn-file");
      expect(readReborn.created_by).toBe(readRebornSnap.created_by);
      expect(readReborn.created_at).toBe(readRebornSnap.created_at);
    } finally {
      await actor2Client?.close();
    }

    // Single super-long line (> 32 KiB) MUST still honor default 32 KiB byte limit
    const singleLongLine = "L".repeat(40_000);
    await client.callOk("folio_write_doc", {
      case_id: c.id,
      filename: "long-line.md",
      body: singleLongLine,
    });
    const longRead = await client.callOk<{ body: string; has_more: boolean }>("folio_read", {
      case_id: c.id,
      filename: "long-line.md",
    });
    expect(Buffer.byteLength(longRead.body, "utf8")).toBeLessThanOrEqual(32_768);
    expect(longRead.has_more).toBe(true);

    // Strict schema type check: string "false" for boolean `archived` MUST be rejected, never coerced to true
    const badBool = await client.callErr("folio_update_case", {
      case_id: c.id,
      expected_revision: 1,
      archived: "false" as unknown as boolean,
    });
    expect(badBool.code).toBe("INVALID_INPUT");
  });
});
