import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getEnv, makeTempDbPath, uniq } from "./helpers/env.js";
import { FolioTestClient } from "./helpers/mcp-client.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("03. Listing, Archiving, Pagination & Multilingual Search (black-box E2E)", () => {
  let client: FolioTestClient;
  const stdioDb = getEnv().transport === "stdio" ? makeTempDbPath("03-search-") : undefined;

  beforeAll(async () => {
    client = await FolioTestClient.connect({ stdioDbPath: stdioDb, clientName: "e2e-03-search" });
  });

  afterAll(async () => {
    await client?.close();
  });

  it("patches nested metadata without losing siblings and rejects ambiguous writes", async () => {
    const { id: case_id } = await client.callOk<{ id: string }>("folio_create_case", {
      title: uniq("patch"), metadata: { app: { role: "reader", color: "blue" }, keep: true, tags: [1, 2] },
    });
    const patch = { case_id, expected_revision: 1, metadata_patch: { app: { color: null, name: "a" }, tags: [3] } };
    for (const bad of [{ ...patch, metadata: {} }, { ...patch, metadata_patch: [] }]) {
      expect((await client.callErr("folio_update_case", bad)).code).toBe("INVALID_INPUT");
    }
    const result = await client.callOk<{ metadata: object }>("folio_update_case", patch);
    expect(result.metadata).toEqual({ app: { role: "reader", name: "a" }, keep: true, tags: [3] });
    expect((await client.callErr("folio_update_case", patch)).code).toBe("REVISION_CONFLICT");
    expect(await client.callOk("folio_list", { metadata_filter: { app: { name: "a" } } })).toMatchObject({
      cases: expect.arrayContaining([expect.objectContaining({ id: case_id })]),
    });
  });
  it("discovers same-title cases by metadata before pagination and replaces metadata by CAS", async () => {
    const title = uniq("identity");
    const metadata = { app: { role: "agent", group: title } };
    const create = (role: string) => client.callOk<{id: string}>("folio_create_case", {
      title, pinned: true, description: "keep", metadata: { app: { role, group: title }, pinned: false },
    });
    const first = await create("agent");
    const second = await create("agent");
    await create("work");
    const query = { metadata_filter: metadata, pinned: true, limit: 1 };
    const page = await client.callOk<{cases: {id: string}[], next_cursor: string}>("folio_list", query);
    expect(page.cases).toHaveLength(1);
    expect(page.next_cursor).toBeTruthy();
    const last = await client.callOk<{cases: {id: string}[], next_cursor: string}>("folio_list", { ...query, cursor: page.next_cursor });
    expect(last.next_cursor).toBeNull();
    expect([...page.cases, ...last.cases].map(c => c.id).sort()).toEqual([first.id, second.id].sort());
    const patch = { case_id: first.id, expected_revision: 1, metadata };
    expect(await client.callOk("folio_update_case", patch)).toMatchObject({ metadata, pinned: true, description: "keep", revision: 2 });
    expect((await client.callErr("folio_update_case", patch)).code).toBe("REVISION_CONFLICT");
    await client.callOk("folio_update_case", { case_id: first.id, expected_revision: 2, title: "changed" });
    expect(await client.callOk("folio_list", { case_id: first.id })).toMatchObject({ case: { metadata } });
    expect((await client.callErr("folio_create_case", {title, metadata: []})).code).toBe("INVALID_INPUT");
  });

  if (getEnv().transport === "http") it("shares Case APIs across HTTP and MCP with tenant and scope checks", async () => {
    const { baseUrl, tokenAWrite, tokenARead, tokenBWrite } = getEnv();
    const post = (op: string, body: object, token = tokenAWrite) => fetch(baseUrl + "/v1/cases/" + op, {
      method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const metadata = { key: uniq("http") };
    const response = await post("create", { title: "HTTP", metadata });
    expect(response.status).toBe(200);
    const { id: case_id } = await response.json();
    expect(await client.callOk("folio_list", { case_id })).toMatchObject({ case: { metadata } });
    expect(await (await post("list", { metadata_filter: metadata }, tokenBWrite)).json()).toMatchObject({ cases: [] });
    const patch = { case_id, expected_revision: 1, metadata: {} };
    expect((await post("update", patch, tokenARead)).status).toBe(403);
    const cleared = await (await post("update", patch)).json();
    expect(cleared).toMatchObject({ metadata: {}, revision: 2 });
    expect(cleared.metadata).toEqual({});
    const updated = await post("update", { case_id, expected_revision: 2, metadata_patch: { flag: true } });
    expect((await updated.json()).metadata).toEqual({ flag: true });
    expect((await post("update", patch)).status).toBe(409);
    expect(await (await post("list", { metadata_filter: metadata })).json()).toMatchObject({ cases: [] });
  });

  it("sorts Cases by updated_at desc, filters archived/tag/updated_since, paginates cleanly, and enforces INV-4", async () => {
    const batchTag = uniq("batch").toLowerCase();
    const createdIds: string[] = [];

    for (let i = 1; i <= 5; i++) {
      const c = await client.callOk<{ id: string; updated_at: string }>("folio_create_case", {
        title: `List Case #${i} (${batchTag})`,
        tags: [batchTag, i % 2 === 0 ? "EvenTag" : "OddTag"],
      });
      createdIds.push(c.id);
      await sleep(25);
    }

    // Archive Case #2 explicitly
    const archivedBefore = await client.callOk<{ revision: number; archived: boolean; updated_at: string }>(
      "folio_update_case",
      {
        case_id: createdIds[1],
        expected_revision: 1,
        archived: true,
      },
    );
    expect(archivedBefore.archived).toBe(true);

    // INV-4: writing a file or appending ledger inside an archived Case refreshes updated_at
    // WITHOUT clearing archived: true
    await sleep(30);
    await client.callOk("folio_write_doc", {
      case_id: createdIds[1],
      filename: "note.md",
      body: "written while archived",
    });
    await client.callOk("folio_append_history", {
      case_id: createdIds[1],
      title: "archived touch",
      body: "must remain archived",
    });

    // Default folio_list hides archived Case #2
    const activeList = await client.callOk<{
      cases: Array<{ id: string; archived: boolean; updated_at: string }>;
    }>("folio_list", { tag: batchTag.toUpperCase(), limit: 20 });

    const activeIds = activeList.cases.map((c) => c.id);
    expect(activeIds).not.toContain(createdIds[1]);
    expect(activeIds).toHaveLength(4);
    // Strict descending updated_at order
    for (let i = 1; i < activeList.cases.length; i++) {
      expect(activeList.cases[i - 1].updated_at >= activeList.cases[i].updated_at).toBe(true);
    }

    // With include_archived: true, Case #2 appears with archived=true and refreshed updated_at
    const allList = await client.callOk<{
      cases: Array<{ id: string; archived: boolean; updated_at: string }>;
    }>("folio_list", { tag: batchTag, include_archived: true, limit: 20 });
    const archivedItem = allList.cases.find((c) => c.id === createdIds[1])!;
    expect(archivedItem).toBeDefined();
    expect(archivedItem.archived).toBe(true);
    expect(archivedItem.updated_at > archivedBefore.updated_at).toBe(true);

    // Cursor pagination with limit=2 across 5 total items: exact page sizes [2, 2, 1], no duplicates, no drops
    const seen = new Set<string>();
    const pageSizes: number[] = [];
    let cursor: string | undefined = undefined;
    for (let page = 0; page < 5; page++) {
      const res: {
        cases: Array<{ id: string }>;
        next_cursor?: string | null;
      } = await client.callOk("folio_list", {
        tag: batchTag,
        include_archived: true,
        limit: 2,
        ...(cursor ? { cursor } : {}),
      });
      pageSizes.push(res.cases.length);
      for (const item of res.cases) {
        expect(seen.has(item.id)).toBe(false);
        seen.add(item.id);
      }
      if (!res.next_cursor) break;
      cursor = res.next_cursor;
    }
    expect(pageSizes).toEqual([2, 2, 1]);
    expect(seen.size).toBe(5);

    // updated_since filter: touch Case #1 now and query with both UTC Z and +08:00 offset representations
    const sinceDate = new Date();
    const sinceIso = sinceDate.toISOString();
    const plus8 = new Date(sinceDate.getTime() + 8 * 3600 * 1000).toISOString().replace("Z", "+08:00");
    await sleep(30);
    await client.callOk("folio_write_doc", {
      case_id: createdIds[0],
      filename: "recent.md",
      body: "fresh update",
    });

    const recentList = await client.callOk<{ cases: Array<{ id: string }> }>("folio_list", {
      tag: batchTag,
      updated_since: sinceIso,
    });
    expect(recentList.cases.map((c) => c.id)).toEqual([createdIds[0]]);

    const recentListOffset = await client.callOk<{ cases: Array<{ id: string }> }>("folio_list", {
      tag: batchTag,
      updated_since: plus8,
    });
    expect(recentListOffset.cases.map((c) => c.id)).toEqual([createdIds[0]]);
  });

  it("searches Chinese (>=3 chars and 1-2 char short terms), English, and FTS special chars across all 4 file kinds with exact 1-based line numbers", async () => {
    const marker = uniq("srch");
    const c = await client.callOk<{ id: string }>("folio_create_case", {
      title: `Search Verification ${marker}`,
      index_body: `# Cover\nline2\n覆盖封面关键词 凤凰架构 ${marker}\n`,
    });

    await client.callOk("folio_add_golden_order", {
      case_id: c.id,
      title: "底账检索",
      quote: `意图底账关键词 玄武红线 ${marker}`,
    });

    await client.callOk("folio_append_history", {
      case_id: c.id,
      title: "历史检索",
      body: `过程账本关键词 朱雀里程碑 ${marker}`,
    });

    const freeBody = [
      "line 1 header",
      "line 2 normal text",
      `line 3 C++ "quoted-term" AND * wildcard ${marker}`,
      `line 4 极短中文词 饕餮 ${marker}`,
    ].join("\n");
    await client.callOk("folio_write_doc", {
      case_id: c.id,
      filename: "notes.md",
      body: freeBody,
    });

    // 1) Cross-file search inside Case hits all 4 file kinds with exact line numbers
    const allHits = await client.callOk<{
      hits: Array<{ case_id: string; filename: string; line: number; snippet: string }>;
    }>("folio_search", { q: marker, case_id: c.id, limit: 20 });

    const hitFiles = new Set(allHits.hits.map((h) => h.filename));
    expect(hitFiles).toEqual(new Set(["index.md", "golden-order.md", "history.md", "notes.md"]));

    const indexHit = allHits.hits.find((h) => h.filename === "index.md")!;
    expect(indexHit.line).toBe(3);

    // 2) Chinese >=3 chars
    const zhLong = await client.callOk<{ hits: Array<{ filename: string; line: number }> }>("folio_search", {
      q: "朱雀里程碑",
      case_id: c.id,
    });
    expect(zhLong.hits.some((h) => h.filename === "history.md")).toBe(true);

    // 3) Short 2-char Chinese term (tests fallback beyond FTS5 trigram minimum length)
    const zhShort = await client.callOk<{ hits: Array<{ filename: string; line: number }> }>("folio_search", {
      q: "饕餮",
      case_id: c.id,
    });
    const shortHit = zhShort.hits.find((h) => h.filename === "notes.md");
    expect(shortHit).toBeDefined();
    expect(shortHit!.line).toBe(4);

    // 4) Special FTS5 syntax characters must never crash the query parser
    for (const q of ['C++', '"quoted-term"', "AND *", "a-b (c)"]) {
      const res = await client.callOk<{ hits: unknown[] }>("folio_search", { q, case_id: c.id });
      expect(Array.isArray(res.hits)).toBe(true);
    }

    // 5) Deleting a free doc removes it from search immediately
    await client.callOk("folio_delete_doc", {
      case_id: c.id,
      filename: "notes.md",
      expected_revision: 1,
    });
    const afterDel = await client.callOk<{ hits: Array<{ filename: string }> }>("folio_search", {
      q: "饕餮",
      case_id: c.id,
    });
    expect(afterDel.hits.some((h) => h.filename === "notes.md")).toBe(false);

    // 6) Archiving the Case hides it from default search, visible when include_archived: true
    await client.callOk("folio_update_case", {
      case_id: c.id,
      expected_revision: 1,
      archived: true,
    });
    const archivedDefault = await client.callOk<{ hits: Array<{ case_id: string }> }>("folio_search", {
      q: "凤凰架构",
    });
    expect(archivedDefault.hits.some((h) => h.case_id === c.id)).toBe(false);

    const archivedIncluded = await client.callOk<{ hits: Array<{ case_id: string }> }>("folio_search", {
      q: "凤凰架构",
      include_archived: true,
    });
    expect(archivedIncluded.hits.some((h) => h.case_id === c.id)).toBe(true);

    // Explicit include_archived: false with case_id MUST still exclude the archived Case
    const archivedExplicitFalse = await client.callOk<{ hits: Array<{ case_id: string }> }>("folio_search", {
      q: "凤凰架构",
      case_id: c.id,
      include_archived: false,
    });
    expect(archivedExplicitFalse.hits).toHaveLength(0);
  });
});
