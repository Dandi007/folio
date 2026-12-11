import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getEnv, makeTempDbPath, uniq } from "./helpers/env.js";
import { FolioTestClient } from "./helpers/mcp-client.js";

describe("06. Protocol Robustness & End-to-End Agent Handoff Workflow (black-box E2E)", () => {
  const env = getEnv();
  const stdioDb = env.transport === "stdio" ? makeTempDbPath("06-proto-") : undefined;
  let agentA: FolioTestClient;
  let agentB: FolioTestClient;

  beforeAll(async () => {
    agentA = await FolioTestClient.connect({ stdioDbPath: stdioDb, clientName: "e2e-06-agent-a" });
    agentB = await FolioTestClient.connect({
      stdioDbPath: stdioDb,
      token: env.transport === "http" ? env.tokenAActor2 || env.tokenAWrite : undefined,
      clientName: "e2e-06-agent-b",
    });
  });

  afterAll(async () => {
    await Promise.all([agentA?.close(), agentB?.close()]);
  });

  it("serves initialize instructions and survives malformed HTTP JSON-RPC payloads without crashing", async () => {
    const instructions = agentA.getInstructions();
    expect(instructions).toBeTruthy();
    expect(instructions!.toLowerCase()).toContain("index.md");

    if (env.transport === "http") {
      // Health endpoint works without auth
      const health = await fetch(`${env.baseUrl}/healthz`);
      expect(health.status).toBe(200);

      // Malformed JSON body must return 400/error and NOT crash the server
      const badJson = await fetch(env.mcpUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${env.tokenAWrite}`,
        },
        body: "{this is not valid json",
      });
      expect(badJson.status).toBeGreaterThanOrEqual(400);
      expect(badJson.status).toBeLessThan(500);
    }

    // Missing required parameter or bad type must fail cleanly while keeping session alive
    const badArgs = await agentA.callRaw("folio_read", {});
    expect(Boolean((badArgs as { isError?: boolean }).isError)).toBe(true);

    // Server still healthy and serving normal requests afterwards
    const listAfter = await agentA.callOk<{ cases: unknown[] }>("folio_list", { limit: 5 });
    expect(Array.isArray(listAfter.cases)).toBe(true);
  });

  it("completes a full ckpt handoff journey from Agent A to cold-start Agent B", async () => {
    const marker = uniq("handoff");

    // Agent A creates Case, conducts research, aligns Golden Order, and runs ckpt
    const c = await agentA.callOk<{ id: string }>("folio_create_case", {
      title: `Agent Handoff ${marker}`,
      tags: ["handoff", "ckpt"],
    });

    const wSurvey = await agentA.callOk<{ revision: number }>("folio_write_doc", {
      case_id: c.id,
      filename: "survey.md",
      body: `# Survey\n\n- Option A: SQLite WAL\n- Option B: MongoDB RS\n\nConclusion: Option A selected for v1.\n`,
    });
    expect(wSurvey.revision).toBe(1);

    // ckpt step 1: Golden Order
    const go = await agentA.callOk<{ entry: number }>("folio_add_golden_order", {
      case_id: c.id,
      title: "Select SQLite WAL for v1",
      quote: "v1 defaults to single-file SQLite with multi-tenant tokens",
      source: `handoff-${marker}`,
      points: ["Zero external DB dependency for local and single-node deployments"],
    });
    expect(go.entry).toBe(1);

    // ckpt step 2: History ledger
    const hist = await agentA.callOk<{ entry: number }>("folio_append_history", {
      case_id: c.id,
      title: "Completed survey and aligned architecture",
      body: "Evaluated SQLite WAL vs MongoDB RS; aligned on SQLite WAL for v1 reference server.",
    });
    expect(hist.entry).toBe(1);

    // ckpt step 4: Refresh final-state one-page index.md
    await agentA.callOk("folio_write_doc", {
      case_id: c.id,
      filename: "index.md",
      expected_revision: 1,
      body: [
        `# Agent Handoff ${marker}`,
        "",
        "## Goal",
        "Deliver SQLite WAL v1 reference server.",
        "",
        "## Status",
        "Architecture aligned (see golden-order.md #1 and survey.md).",
        "",
        "## Next",
        "Implement storage layer and run make e2e.",
        "",
        "## Materials",
        "- survey.md: Storage comparison",
        "- golden-order.md: Human decisions",
        "- history.md: Progress ledger",
      ].join("\n"),
    });

    // Cold-start Agent B resumes solely via progressive disclosure
    const bIndex = await agentB.callOk<{ filename: string; body: string; revision: number }>("folio_read", {
      case_id: c.id,
    });
    expect(bIndex.filename).toBe("index.md");
    expect(bIndex.revision).toBe(2);
    expect(bIndex.body).toContain("Implement storage layer");

    const bGo = await agentB.callOk<{ body: string }>("folio_read", {
      case_id: c.id,
      filename: "golden-order.md",
    });
    expect(bGo.body).toContain("Select SQLite WAL for v1");

    // Agent B advances the work and updates index.md using its returned revision
    const bEdit = await agentB.callOk<{ revision: number }>("folio_edit_doc", {
      case_id: c.id,
      filename: "index.md",
      expected_revision: bIndex.revision,
      edits: [{ old: "Implement storage layer and run make e2e.", new: "Storage layer implemented; E2E green." }],
    });
    expect(bEdit.revision).toBe(3);

    const bHist = await agentB.callOk<{ entry: number }>("folio_append_history", {
      case_id: c.id,
      title: "Agent B completed storage milestone",
      body: "Resumed from index.md and updated status.",
    });
    expect(bHist.entry).toBe(2);
  });
});
