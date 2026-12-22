import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getEnv, uniq } from "./helpers/env.js";
import { FolioTestClient } from "./helpers/mcp-client.js";

interface RestartState {
  emptyId: string;
  caseId: string;
  searchToken: string;
  binarySha1: string;
  binarySha2: string;
}

describe("07. Real Container Restart Persistence & Ledger Continuation (Docker E2E)", () => {
  const env = getEnv();
  const statePath = join(env.stateDir, "restart-state.json");
  let client: FolioTestClient;

  beforeAll(async () => {
    if (env.restartPhase !== "prepare" && env.restartPhase !== "verify") {
      throw new Error(`FOLIO_RESTART_PHASE must be 'prepare' or 'verify', got '${env.restartPhase}'`);
    }
    client = await FolioTestClient.connect({
      transport: "http",
      token: env.tokenAWrite,
      clientName: `e2e-07-${env.restartPhase}`,
    });
  });

  afterAll(async () => {
    await client?.close();
  });

  if (env.restartPhase === "prepare") {
    it("writes Case, versioned free doc, and ledger entries #1-#2 before container restart", async () => {
      const searchToken = `重启持久化校验词_${uniq("persist")}`;
      const c = await client.callOk<{ id: string }>("folio_create_case", {
        title: `Restart Persistence ${searchToken}`,
        tags: ["restart-e2e"],
      });

      const w1 = await client.callOk<{ revision: number }>("folio_write_doc", {
        case_id: c.id,
        filename: "durable.md",
        body: `v1-before-restart ${searchToken}`,
      });
      await client.callOk("folio_write_doc", {
        case_id: c.id,
        filename: "durable.md",
        expected_revision: w1.revision,
        body: `v2-before-restart ${searchToken}`,
      });

      const go1 = await client.callOk<{ entry: number }>("folio_add_golden_order", {
        case_id: c.id,
        title: "Before restart GO #1",
        quote: "must survive container restart",
      });
      const go2 = await client.callOk<{ entry: number }>("folio_add_golden_order", {
        case_id: c.id,
        title: "Before restart GO #2",
        quote: "next entry after restart must be #3",
        supersedes: [1],
      });
      expect([go1.entry, go2.entry]).toEqual([1, 2]);

      const h1 = await client.callOk<{ entry: number }>("folio_append_history", {
        case_id: c.id,
        title: "Before restart History #1",
        body: "first chunk",
      });
      const h2 = await client.callOk<{ entry: number }>("folio_append_history", {
        case_id: c.id,
        title: "Before restart History #2",
        body: `second chunk ${searchToken}`,
      });
      expect([h1.entry, h2.entry]).toEqual([1, 2]);

      const binV1 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03, 0x04]);
      const binV2 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x09, 0x08, 0x07, 0x06, 0x05]);
      const put1 = await fetch(`${env.baseUrl}/v1/cases/${c.id}/files/restart/asset.bin`, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${env.tokenAWrite}`,
          "content-type": "application/octet-stream",
        },
        body: binV1,
      });
      expect(put1.status).toBe(200);
      const put2 = await fetch(`${env.baseUrl}/v1/cases/${c.id}/files/restart/asset.bin?expected_revision=1`, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${env.tokenAWrite}`,
          "content-type": "application/octet-stream",
        },
        body: binV2,
      });
      expect(put2.status).toBe(200);

      const empty = await client.callOk<{ id: string }>("folio_create_case", {
        title: "No cover", template: "empty", metadata: { marker: searchToken },
      });
      const state: RestartState = {
        emptyId: empty.id,
        caseId: c.id,
        searchToken,
        binarySha1: createHash("sha256").update(binV1).digest("hex"),
        binarySha2: createHash("sha256").update(binV2).digest("hex"),
      };
      writeFileSync(statePath, JSON.stringify(state, null, 2), "utf8");
    });
  } else {
    it("preserves all docs, historical snapshots, FTS search, revoked tokens, and continues ledger numbering at #3 after real container restart", async () => {
      const state = JSON.parse(readFileSync(statePath, "utf8")) as RestartState;
      expect(await client.callOk("folio_list", { case_id: state.emptyId })).toMatchObject({
        case: { metadata: { marker: state.searchToken } }, files: [],
      });
      await client.callOk("folio_write_doc", { case_id: state.emptyId, filename: "history.md", body: "ordinary" });
      const detail = await client.callOk<{ files: object[] }>("folio_list", { case_id: state.caseId });
      expect(detail.files).toEqual(expect.arrayContaining([
        expect.objectContaining({ filename: "index.md", rule: "protected" }),
        expect.objectContaining({ filename: "history.md", rule: "append_only" }),
      ]));

      // 1) Revoked token MUST still be rejected with 401 after restart
      const revokedProbe = await fetch(env.mcpUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${env.tokenRevoked}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      });
      expect(revokedProbe.status).toBe(401);

      // 2) Latest file & historical revision=1 snapshot intact
      const latest = await client.callOk<{ revision: number; body: string }>("folio_read", {
        case_id: state.caseId,
        filename: "durable.md",
      });
      expect(latest.revision).toBe(2);
      expect(latest.body).toContain("v2-before-restart");

      const snap1 = await client.callOk<{ revision: number; body: string }>("folio_read", {
        case_id: state.caseId,
        filename: "durable.md",
        at_revision: 1,
      });
      expect(snap1.revision).toBe(1);
      expect(snap1.body).toContain("v1-before-restart");

      // 2b) Nested S3 binary latest (rev 2) & historical snapshot (rev 1) survive container restart
      const getBinLatest = await fetch(`${env.baseUrl}/v1/cases/${state.caseId}/files/restart/asset.bin`, {
        headers: { authorization: `Bearer ${env.tokenAWrite}` },
      });
      expect(getBinLatest.status).toBe(200);
      expect(getBinLatest.headers.get("x-folio-revision")).toBe("2");
      const latestBytes = Buffer.from(await getBinLatest.arrayBuffer());
      expect(createHash("sha256").update(latestBytes).digest("hex")).toBe(state.binarySha2);

      const getBinSnap1 = await fetch(`${env.baseUrl}/v1/cases/${state.caseId}/files/restart/asset.bin?at_revision=1`, {
        headers: { authorization: `Bearer ${env.tokenAWrite}` },
      });
      expect(getBinSnap1.status).toBe(200);
      expect(getBinSnap1.headers.get("x-folio-revision")).toBe("1");
      const snap1Bytes = Buffer.from(await getBinSnap1.arrayBuffer());
      expect(createHash("sha256").update(snap1Bytes).digest("hex")).toBe(state.binarySha1);

      // 3) Chinese full-text search still finds data across restart
      const hits = await client.callOk<{ hits: Array<{ filename: string }> }>("folio_search", {
        q: state.searchToken,
        case_id: state.caseId,
      });
      expect(hits.hits.some((h) => h.filename === "durable.md")).toBe(true);
      expect(hits.hits.some((h) => h.filename === "history.md")).toBe(true);

      // 4) Continuing append-only ledgers MUST allocate #3 (never reset to #1)
      const go3 = await client.callOk<{ entry: number }>("folio_add_golden_order", {
        case_id: state.caseId,
        title: "After restart GO #3",
        quote: "ledger sequence preserved across restart",
        supersedes: [2],
      });
      expect(go3.entry).toBe(3);

      const h3 = await client.callOk<{ entry: number }>("folio_append_history", {
        case_id: state.caseId,
        title: "After restart History #3",
        body: "sequence preserved across container restart",
      });
      expect(h3.entry).toBe(3);
    });
  }
});
