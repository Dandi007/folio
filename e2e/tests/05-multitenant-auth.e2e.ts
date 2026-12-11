import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getEnv, uniq } from "./helpers/env.js";
import { FolioTestClient } from "./helpers/mcp-client.js";

const READ_TOOLS = ["folio_list", "folio_read", "folio_search"];
const ALL_TOOLS = [
  "folio_add_golden_order",
  "folio_append_history",
  "folio_create_case",
  "folio_delete_doc",
  "folio_edit_doc",
  "folio_list",
  "folio_read",
  "folio_search",
  "folio_update_case",
  "folio_write_doc",
];

describe("05. Multi-Tenant Zero-Leak Isolation & Auth Security (HTTP E2E)", () => {
  const env = getEnv();
  let clientAWrite: FolioTestClient;
  let clientARead: FolioTestClient;
  let clientAActor2: FolioTestClient;
  let clientBWrite: FolioTestClient;

  beforeAll(async () => {
    if (env.transport !== "http") {
      throw new Error("05-multitenant-auth.e2e.ts requires HTTP multi-tenant mode");
    }
    [clientAWrite, clientARead, clientAActor2, clientBWrite] = await Promise.all([
      FolioTestClient.connect({ transport: "http", token: env.tokenAWrite, clientName: "e2e-05-a-write" }),
      FolioTestClient.connect({ transport: "http", token: env.tokenARead, clientName: "e2e-05-a-read" }),
      FolioTestClient.connect({ transport: "http", token: env.tokenAActor2, clientName: "e2e-05-a-actor2" }),
      FolioTestClient.connect({ transport: "http", token: env.tokenBWrite, clientName: "e2e-05-b-write" }),
    ]);
  });

  afterAll(async () => {
    await Promise.all([
      clientAWrite?.close(),
      clientARead?.close(),
      clientAActor2?.close(),
      clientBWrite?.close(),
    ]);
  });

  it("rejects missing, malformed, unknown, expired, and revoked Bearer tokens with HTTP 401", async () => {
    const cases: Array<{ label: string; authHeader?: string }> = [
      { label: "missing header" },
      { label: "malformed scheme", authHeader: "Basic dXNlcjpwYXNz" },
      { label: "unknown token", authHeader: "Bearer fl_unknown_000000000000000000000000" },
      { label: "expired token", authHeader: `Bearer ${env.tokenExpired}` },
      { label: "revoked token", authHeader: `Bearer ${env.tokenRevoked}` },
    ];

    for (const tc of cases) {
      const headers: Record<string, string> = {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      };
      if (tc.authHeader) headers["authorization"] = tc.authHeader;

      const res = await fetch(env.mcpUrl, {
        method: "POST",
        headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "unauth-probe", version: "0.1.0" },
          },
        }),
      });
      expect(res.status, `expected 401 for ${tc.label}`).toBe(401);
    }
  });

  it("exposes all 10 tools to write tokens and strictly only 3 read tools to read-only tokens; rejects direct write calls with FORBIDDEN", async () => {
    expect(await clientAWrite.listToolNames()).toEqual(ALL_TOOLS);
    expect(await clientARead.listToolNames()).toEqual(READ_TOOLS);
    expect(clientARead.getInstructions()?.toLowerCase()).toContain("read-only");

    const c = await clientAWrite.callOk<{ id: string }>("folio_create_case", {
      title: `ReadOnly Guard ${uniq("case")}`,
    });
    await clientAWrite.callOk("folio_write_doc", {
      case_id: c.id,
      filename: "doc.md",
      body: "original-content",
    });

    // Read-only client CAN read and search
    const readRes = await clientARead.callOk<{ body: string }>("folio_read", {
      case_id: c.id,
      filename: "doc.md",
    });
    expect(readRes.body).toContain("original-content");

    // Bypassing tools/list and invoking every write tool directly MUST return FORBIDDEN
    const writeAttempts: Array<[string, Record<string, unknown>]> = [
      ["folio_create_case", { title: "forbidden create" }],
      ["folio_update_case", { case_id: c.id, expected_revision: 1, title: "hacked" }],
      ["folio_add_golden_order", { case_id: c.id, title: "hack", quote: "hack" }],
      ["folio_append_history", { case_id: c.id, title: "hack", body: "hack" }],
      ["folio_write_doc", { case_id: c.id, filename: "hack.md", body: "hack" }],
      ["folio_edit_doc", { case_id: c.id, filename: "doc.md", expected_revision: 1, edits: [{ old: "original", new: "hacked" }] }],
      ["folio_delete_doc", { case_id: c.id, filename: "doc.md", expected_revision: 1 }],
    ];

    for (const [tool, args] of writeAttempts) {
      const err = await clientARead.callErr(tool, args);
      expect(err.code, `read-only call to ${tool} must be FORBIDDEN`).toBe("FORBIDDEN");
    }

    // Confirm data untouched
    const verify = await clientAWrite.callOk<{ revision: number; body: string }>("folio_read", {
      case_id: c.id,
      filename: "doc.md",
    });
    expect(verify.revision).toBe(1);
    expect(verify.body).toContain("original-content");
  });

  it("enforces strict cross-tenant isolation across list, full-text search, and direct case_id probes", async () => {
    const secretPhrase = `TenantA绝密暗语_${uniq("secret")}`;
    const cA = await clientAWrite.callOk<{ id: string }>("folio_create_case", {
      title: `Tenant A Secret Case ${secretPhrase}`,
      index_body: `# Secret\n${secretPhrase}\n`,
    });
    await clientAWrite.callOk("folio_write_doc", {
      case_id: cA.id,
      filename: "vault.md",
      body: `Confidential: ${secretPhrase}`,
    });
    await clientAWrite.callOk("folio_add_golden_order", {
      case_id: cA.id,
      title: "Secret rule",
      quote: secretPhrase,
    });
    await clientAWrite.callOk("folio_append_history", {
      case_id: cA.id,
      title: "Secret history",
      body: secretPhrase,
    });

    // Tenant B must not see Tenant A's Case in folio_list
    const listB = await clientBWrite.callOk<{ cases: Array<{ id: string }> }>("folio_list", {
      include_archived: true,
      limit: 100,
    });
    expect(listB.cases.some((c) => c.id === cA.id)).toBe(false);

    // Tenant B must get ZERO hits in folio_search (critical FTS tenant isolation check!)
    const searchB = await clientBWrite.callOk<{ hits: Array<{ case_id: string }> }>("folio_search", {
      q: secretPhrase,
      include_archived: true,
    });
    expect(searchB.hits).toHaveLength(0);

    // Direct access attempts by Tenant B using Tenant A's real case_id must ALL be rejected
    const crossTenantOps: Array<[string, Record<string, unknown>]> = [
      ["folio_list", { case_id: cA.id }],
      ["folio_read", { case_id: cA.id }],
      ["folio_read", { case_id: cA.id, filename: "vault.md" }],
      ["folio_update_case", { case_id: cA.id, expected_revision: 1, title: "pwned" }],
      ["folio_write_doc", { case_id: cA.id, filename: "evil.md", body: "pwned" }],
      ["folio_edit_doc", { case_id: cA.id, filename: "vault.md", expected_revision: 1, edits: [{ old: "Confidential", new: "Public" }] }],
      ["folio_delete_doc", { case_id: cA.id, filename: "vault.md", expected_revision: 1 }],
      ["folio_add_golden_order", { case_id: cA.id, title: "pwn", quote: "pwn" }],
      ["folio_append_history", { case_id: cA.id, title: "pwn", body: "pwn" }],
    ];

    for (const [tool, args] of crossTenantOps) {
      const err = await clientBWrite.callErr(tool, args);
      expect(["NOT_FOUND", "FORBIDDEN"]).toContain(err.code);
    }

    // Tenant A's data remains intact
    const verifyA = await clientAWrite.callOk<{ revision: number; body: string }>("folio_read", {
      case_id: cA.id,
      filename: "vault.md",
    });
    expect(verifyA.revision).toBe(1);
    expect(verifyA.body).toContain(secretPhrase);
  });

  it("tracks distinct actor attribution across two write tokens in the same tenant", async () => {
    const c = await clientAWrite.callOk<{ id: string; created_by: string; updated_by: string }>("folio_create_case", {
      title: `Actor Attribution ${uniq("case")}`,
    });
    expect(c.created_by).toBe("user:alice");

    const w1 = await clientAWrite.callOk<{ revision: number }>("folio_write_doc", {
      case_id: c.id,
      filename: "review.md",
      body: "draft by alice",
    });
    await clientAActor2.callOk("folio_edit_doc", {
      case_id: c.id,
      filename: "review.md",
      expected_revision: w1.revision,
      edits: [{ old: "draft by alice", new: "reviewed by reviewer" }],
    });

    const latest = await clientAWrite.callOk<{ created_by: string; updated_by: string }>("folio_read", {
      case_id: c.id,
      filename: "review.md",
    });
    expect(latest.created_by).toBe("user:alice");
    expect(latest.updated_by).toBe("agent:reviewer");

    const snap1 = await clientAWrite.callOk<{ updated_by: string }>("folio_read", {
      case_id: c.id,
      filename: "review.md",
      at_revision: 1,
    });
    expect(snap1.updated_by).toBe("user:alice");
  });
});
