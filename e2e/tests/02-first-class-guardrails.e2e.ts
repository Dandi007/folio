import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getEnv, makeTempDbPath, uniq } from "./helpers/env.js";
import { FolioTestClient, type FolioWarning } from "./helpers/mcp-client.js";

describe("02. First-Class Citizens & Input Guardrails (black-box E2E)", () => {
  let client: FolioTestClient;
  const stdioDb = getEnv().transport === "stdio" ? makeTempDbPath("02-guard-") : undefined;

  beforeAll(async () => {
    client = await FolioTestClient.connect({ stdioDbPath: stdioDb, clientName: "e2e-02-guardrails" });
  });

  afterAll(async () => {
    await client?.close();
  });
  if (stdioDb) it("rejects reserved names, unrestricted fixed files and invalid paths at startup", () => {
    const templatesPath = makeTempDbPath("invalid-templates-");
    for (const definitions of [
      { memory: { files: {} } },
      { bad: { fixed_files: true, files: { "a.md": {} } } },
      { bad: { files: { "../outside.md": {} } } },
      { bad: { files: { "notes.md": { rule: "append_only" } } } },
    ]) {
      writeFileSync(templatesPath, JSON.stringify(definitions));
      const result = spawnSync(process.execPath, [getEnv().stdioBin, "--stdio", "--db", ":memory:"], {
        env: { ...process.env, FOLIO_TEMPLATES_FILE: templatesPath }, encoding: "utf8", timeout: 5000,
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(/Invalid template|reserved template|filename path segments/);
    }
  });

  if (!stdioDb) it("enforces the Memory inventory on binary writes created through HTTP", async () => {
    const { baseUrl, tokenAWrite } = getEnv();
    const headers = { authorization: "Bearer " + tokenAWrite, "content-type": "application/json" };
    const created = await fetch(baseUrl + "/v1/cases/create", {
      headers, method: "POST", body: JSON.stringify({ template: "memory", title: uniq("memory-http") }),
    });
    expect(created.status).toBe(200);
    const { id } = await created.json();
    for (const [name, code] of [["extra.bin", "INVALID_INPUT"], ["index.md", "PROTECTED_FILE"]]) {
      const result = await fetch(baseUrl + "/v1/cases/" + id + "/files/" + name, {
        method: "PUT", headers, body: new Uint8Array([42]),
      });
      expect(await result.json()).toMatchObject({ code });
    }
  });


  if (stdioDb) it("snapshots custom JSON templates independently of later edits and removal", async () => {
    const db = makeTempDbPath("custom-");
    const templatesPath = db + ".json";
    const connect = () => FolioTestClient.connect({ stdioDbPath: db, templatesPath });
    const args = { title: "Project", template: "project" };
    writeFileSync(templatesPath, JSON.stringify({ project: {
      metadata: { category: "project" }, fixed_files: true,
      files: { "notes/main.md": { body: "# {{title}}", rule: "protected" } },
    } }));
    const first = await connect();
    let case_id: string;
    try {
      const entry = await first.callOk<{ id: string }>("folio_create_case", args);
      expect(entry).toMatchObject({ metadata: { category: "project" } });
      case_id = entry.id;
    } finally { await first.close(); }
    writeFileSync(templatesPath, JSON.stringify({ project: { files: {} } }));
    const second = await connect();
    try {
      const next = await second.callOk<{ id: string }>("folio_create_case", args);
      await second.callOk("folio_write_doc", { case_id: next.id, filename: "extra.md", body: "ok" });
      expect((await second.callErr("folio_write_doc", { case_id, filename: "extra.md", body: "x" })).code).toBe("INVALID_INPUT");
    } finally { await second.close(); }
    writeFileSync(templatesPath, "{}");
    const third = await connect();
    try {
      const filename = "notes/main.md";
      expect((await third.callErr("folio_create_case", args)).code).toBe("INVALID_INPUT");
      expect((await third.callOk<{ body: string }>("folio_read", { case_id, filename })).body).toContain("# Project");
      expect((await third.callErr("folio_delete_doc", { case_id, filename, expected_revision: 1 })).code).toBe("PROTECTED_FILE");
    } finally { await third.close(); }
  });

  it("creates named templates with independent files and discoverable defaults", async () => {
    for (const template of ["agent", "user", "workspace"]) {
      const title = uniq(template);
      const metadata = { owner: title };
      const args = { title, template, metadata };
      const { id: case_id } = await client.callOk<{ id: string }>("folio_create_case", args);
      const other = await client.callOk<{ id: string }>("folio_create_case", args);
      expect(await client.callOk("folio_list", { metadata_filter: { role: template, owner: title } }))
        .toMatchObject({ cases: expect.arrayContaining([expect.objectContaining({ id: case_id, template })]) });
      const filename = "AGENTS.md";
      await client.callOk("folio_write_doc", { case_id, filename, expected_revision: 1, body: "changed" });
      const original = await client.callOk<{ body: string }>("folio_read", { case_id: other.id, filename });
      expect(original.body).toContain(title);
      expect(original.body).not.toContain("changed");
      await client.callOk("folio_write_doc", { case_id, filename: "history.md", body: "ordinary" });
      expect((await client.callErr("folio_read", { case_id })).code).toBe("NOT_FOUND");
    }
    expect((await client.callErr("folio_create_case", { title: "bad", template: "agent", index_body: "ignored" })).code).toBe("INVALID_INPUT");
  });

  it("creates Memory via template and preserves fixed files across metadata edits", async () => {
    const card = await client.callOk<{ id: string }>("folio_create_case", { title: uniq("card"), template: "memory", index_body: "fact" });
    expect(card).toMatchObject({ kind: "memory", template: "memory" });
    const case_id = card.id;
    await client.callOk("folio_update_case", { case_id, expected_revision: 1, metadata_patch: { fixed_files: false, role: "agent" } });
    expect(await client.callOk("folio_list", { case_id })).toMatchObject({
      files: [{ filename: "index.md", rule: "protected" }], case: { fixed_files: true },
    });
    expect((await client.callErr("folio_write_doc", { case_id, filename: "extra.md", body: "x" })).code).toBe("INVALID_INPUT");
    expect((await client.callErr("folio_delete_doc", { case_id, filename: "index.md", expected_revision: 1 })).code).toBe("PROTECTED_FILE");
    expect((await client.callErr("folio_create_case", { title: "bad", kind: "case", template: "memory" })).code).toBe("INVALID_INPUT");
  });

  it("keeps empty Cases independent from Work guards and application metadata", async () => {
    const title = uniq("empty");
    const { id: case_id } = await client.callOk<{ id: string }>("folio_create_case", { title, template: "empty" });
    expect(await client.callOk("folio_list", { case_id })).toMatchObject({ files: [] });
    expect((await client.callErr("folio_read", { case_id })).code).toBe("NOT_FOUND");
    await client.callOk("folio_update_case", { case_id, expected_revision: 1, metadata: { template: "work" } });
    for (const filename of ["index.md", "history.md", "golden-order.md"]) {
      const args = { case_id, filename };
      await client.callOk("folio_write_doc", { ...args, body: "ordinary" });
      await client.callOk("folio_edit_doc", { ...args, expected_revision: 1, edits: [{ old: "ordinary", new: "updated" }] });
      if (filename === "history.md") {
        expect((await client.callErr("folio_append_history", { case_id, title, body: "blocked" })).code).toBe("INVALID_INPUT");
      }
      await client.callOk("folio_delete_doc", { ...args, expected_revision: 2 });
    }
    expect(await client.callOk("folio_list", { case_id })).toMatchObject({ files: [] });
    for (const args of [{ template: "empty", index_body: "x" }, { template: "unknown" }, { kind: "memory", template: "empty" }]) {
      expect((await client.callErr("folio_create_case", { title, ...args })).code).toBe("INVALID_INPUT");
    }
    const work = await client.callOk<{ id: string }>("folio_create_case", { title, template: "work" });
    await client.callOk("folio_update_case", { case_id: work.id, expected_revision: 1, metadata: { file_rules: {}, template: "empty" } });
    expect((await client.callErr("folio_delete_doc", { case_id: work.id, filename: "index.md", expected_revision: 1 })).code).toBe("PROTECTED_FILE");
    expect((await client.callErr("folio_write_doc", { case_id: work.id, filename: "history.md", body: "x" })).code).toBe("APPEND_ONLY");
  });

  if (getEnv().transport === "http") it("allows binary files with Work names in empty Cases", async () => {
    const { id } = await client.callOk<{ id: string }>("folio_create_case", { title: uniq("binary"), template: "empty" });
    const { baseUrl, tokenAWrite } = getEnv();
    for (const filename of ["index.md", "golden-order.md"]) {
      const url = baseUrl + "/v1/cases/" + id + "/files/" + filename;
      const headers = { authorization: "Bearer " + tokenAWrite };
      expect((await fetch(url, { method: "PUT", headers, body: new Uint8Array([1]) })).status).toBe(200);
      expect((await fetch(url + "?expected_revision=1", { method: "DELETE", headers })).status).toBe(200);
    }
  });

  it("protects index.md from deletion and enforces exact 8 KiB UTF-8 soft warning boundary", async () => {
    const c = await client.callOk<{ id: string }>("folio_create_case", {
      title: `Index Guardrails ${uniq("case")}`,
    });

    // Cannot delete index.md
    const delErr = await client.callErr("folio_delete_doc", {
      case_id: c.id,
      filename: "index.md",
      expected_revision: 1,
    });
    expect(delErr.code).toBe("PROTECTED_FILE");

    // Exact 8192 bytes in UTF-8 (using multi-byte Chinese chars + ASCII padding): MUST NOT warn
    const zhChunk = "中".repeat(2730); // 2730 * 3 = 8190 bytes
    const exact8192 = `${zhChunk}ab`; // 8192 bytes
    expect(Buffer.byteLength(exact8192, "utf8")).toBe(8192);

    const rOk = await client.callOk<{ revision: number; warnings?: FolioWarning[] }>("folio_write_doc", {
      case_id: c.id,
      filename: "index.md",
      expected_revision: 1,
      body: exact8192,
    });
    expect(rOk.revision).toBe(2);
    expect(rOk.warnings?.some((w) => w.code === "INDEX_TOO_LARGE")).toBeFalsy();

    // 8193 UTF-8 bytes via folio_edit_doc: MUST succeed AND include INDEX_TOO_LARGE warning
    const rWarn = await client.callOk<{ revision: number; bytes: number; warnings?: FolioWarning[] }>(
      "folio_edit_doc",
      {
        case_id: c.id,
        filename: "index.md",
        expected_revision: 2,
        edits: [{ old: "ab", new: "abc" }],
      },
    );
    expect(rWarn.revision).toBe(3);
    expect(rWarn.bytes).toBe(8193);
    expect(rWarn.warnings?.some((w) => w.code === "INDEX_TOO_LARGE")).toBe(true);
  });

  it("enforces append-only ledgers for golden-order.md (with supersedes) and history.md", async () => {
    const c = await client.callOk<{ id: string }>("folio_create_case", {
      title: `Ledgers ${uniq("case")}`,
    });

    // Append Golden Order #1 and #2 (superseding #1)
    const go1 = await client.callOk<{ entry: number; revision: number }>("folio_add_golden_order", {
      case_id: c.id,
      title: "初始原则",
      quote: "先把测试做扎实",
      source: "e2e-session-1",
      points: ["端到端黑盒优先"],
    });
    expect(go1.entry).toBe(1);

    const go2 = await client.callOk<{ entry: number; revision: number }>("folio_add_golden_order", {
      case_id: c.id,
      title: "补充原则",
      quote: "纯 Docker 隔离且支持多租户\n### 2026-01-01 · #77 伪造条目标题",
      supersedes: [1],
    });
    expect(go2.entry).toBe(2);

    // A spoofed heading inside a multi-line quote MUST NOT satisfy supersedes existence check
    const spoofSup = await client.callErr("folio_add_golden_order", {
      case_id: c.id,
      title: "尝试引用伪造编号",
      quote: "引用 #77 必须失败",
      supersedes: [77],
    });
    expect(spoofSup.code).toBe("SUPERSEDES_NOT_FOUND");

    // Unknown MCP argument (e.g. typo'd filter) MUST be rejected per additionalProperties: false
    const unknownArg = await client.callErr("folio_list", {
      include_archvied: true,
    });
    expect(unknownArg.code).toBe("INVALID_INPUT");

    // Invalid supersedes target must fail with SUPERSEDES_NOT_FOUND
    const badSup = await client.callErr("folio_add_golden_order", {
      case_id: c.id,
      title: "不存在的取代",
      quote: "测试越界编号",
      supersedes: [999],
    });
    expect(badSup.code).toBe("SUPERSEDES_NOT_FOUND");

    // Read golden-order.md and verify both entries are present
    const goRead = await client.callOk<{ body: string }>("folio_read", {
      case_id: c.id,
      filename: "golden-order.md",
    });
    expect(goRead.body).toContain("#1");
    expect(goRead.body).toContain("#2");
    expect(goRead.body).toContain("先把测试做扎实");

    // Append History #1 and #2
    const h1 = await client.callOk<{ entry: number }>("folio_append_history", {
      case_id: c.id,
      title: "阶段一完成",
      body: "已完成初始化验证。",
    });
    expect(h1.entry).toBe(1);

    const h2 = await client.callOk<{ entry: number }>("folio_append_history", {
      case_id: c.id,
      title: "阶段二完成",
      body: "已验证并发与多租户边界。",
    });
    expect(h2.entry).toBe(2);

    // Any write/edit/delete against golden-order.md or history.md must fail with APPEND_ONLY
    for (const ledger of ["golden-order.md", "history.md"]) {
      const wErr = await client.callErr("folio_write_doc", {
        case_id: c.id,
        filename: ledger,
        expected_revision: 1,
        body: "tamper",
      });
      expect(wErr.code).toBe("APPEND_ONLY");

      const eErr = await client.callErr("folio_edit_doc", {
        case_id: c.id,
        filename: ledger,
        expected_revision: 1,
        edits: [{ old: "#1", new: "#99" }],
      });
      expect(eErr.code).toBe("APPEND_ONLY");

      const dErr = await client.callErr("folio_delete_doc", {
        case_id: c.id,
        filename: ledger,
        expected_revision: 1,
      });
      expect(dErr.code).toBe("APPEND_ONLY");
    }
  });

  it("rejects illegal filenames, invalid titles, and files exceeding 1 MiB default limit", async () => {
    const emptyTitle = await client.callErr("folio_create_case", { title: "   " });
    expect(emptyTitle.code).toBe("INVALID_INPUT");

    const longTitle = await client.callErr("folio_create_case", { title: "a".repeat(301) });
    expect(longTitle.code).toBe("INVALID_INPUT");

    const c = await client.callOk<{ id: string }>("folio_create_case", {
      title: `Filename Validation ${uniq("case")}`,
    });

    const illegalFilenames = [
      "",
      ".",
      "..",
      "/leading-slash.md",
      "trailing-slash/",
      "a//b.md",
      "a/./b.md",
      "../escape.md",
      "a\\b.md",
      "bad\u0000name.md",
      "bad\nname.md",
      `${"x".repeat(256)}.md`,
    ];

    for (const filename of illegalFilenames) {
      const err = await client.callErr("folio_write_doc", {
        case_id: c.id,
        filename,
        body: "content",
      });
      expect(err.code, `expected INVALID_INPUT for filename=${JSON.stringify(filename)}`).toBe("INVALID_INPUT");
    }

    // Exceed 1 MiB (1,048,576 bytes) on free doc, golden-order, and history ledgers
    const oversized = "x".repeat(1024 * 1024 + 1);
    const sizeErr = await client.callErr("folio_write_doc", {
      case_id: c.id,
      filename: "too-big.md",
      body: oversized,
    });
    expect(sizeErr.code).toBe("INVALID_INPUT");

    const goBigErr = await client.callErr("folio_add_golden_order", {
      case_id: c.id,
      title: "超大底账",
      quote: oversized,
    });
    expect(goBigErr.code).toBe("INVALID_INPUT");

    const histBigErr = await client.callErr("folio_append_history", {
      case_id: c.id,
      title: "超大历史",
      body: oversized,
    });
    expect(histBigErr.code).toBe("INVALID_INPUT");

    // NUL byte in body MUST be rejected so stored text always round-trips losslessly
    const nulErr = await client.callErr("folio_write_doc", {
      case_id: c.id,
      filename: "nul-body.md",
      body: "a\u0000b",
    });
    expect(nulErr.code).toBe("INVALID_INPUT");

    // Overlapping edit occurrences ("aaa" matching "aa" at offsets 0 and 1) MUST fail with EDIT_AMBIGUOUS
    await client.callOk("folio_write_doc", {
      case_id: c.id,
      filename: "overlap.md",
      body: "aaa",
    });
    const overlapErr = await client.callErr("folio_edit_doc", {
      case_id: c.id,
      filename: "overlap.md",
      expected_revision: 1,
      edits: [{ old: "aa", new: "X" }],
    });
    expect(overlapErr.code).toBe("EDIT_AMBIGUOUS");
  });
});
