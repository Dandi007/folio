import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getEnv, makeTempDbPath, uniq } from "./helpers/env.js";
import { FolioTestClient } from "./helpers/mcp-client.js";

describe("04. Real Multi-Client Concurrency & CAS Safety (black-box E2E)", () => {
  const WORKER_COUNT = 10;
  const LEDGER_WORKERS = 16;
  const stdioDb = getEnv().transport === "stdio" ? makeTempDbPath("04-conc-") : undefined;
  let clients: FolioTestClient[] = [];

  beforeAll(async () => {
    // Open genuinely separate MCP client connections (or separate stdio processes sharing one SQLite WAL file)
    clients = await Promise.all(
      Array.from({ length: WORKER_COUNT }, (_, i) =>
        FolioTestClient.connect({ stdioDbPath: stdioDb, clientName: `e2e-04-worker-${i}` }),
      ),
    );
  });

  afterAll(async () => {
    await Promise.all(clients.map((c) => c.close()));
  });

  it("allows strictly 1 winner and N-1 REVISION_CONFLICT on concurrent same-revision file writes and case updates", async () => {
    const primary = clients[0];
    const c = await primary.callOk<{ id: string }>("folio_create_case", {
      title: `Concurrency CAS ${uniq("case")}`,
    });

    await primary.callOk("folio_write_doc", {
      case_id: c.id,
      filename: "shared.md",
      body: "initial-v1",
    });

    // 10 clients race to update shared.md at expected_revision=1
    const fileRace = await Promise.all(
      clients.map(async (cli, idx) => {
        const res = await cli.callRaw("folio_write_doc", {
          case_id: c.id,
          filename: "shared.md",
          expected_revision: 1,
          body: `winner-payload-${idx}`,
        });
        const isError = Boolean((res as { isError?: boolean }).isError);
        const text = ((res as { content?: Array<{ text?: string }> }).content?.[0]?.text ?? "{}");
        return { idx, isError, data: JSON.parse(text) as { code?: string; revision?: number } };
      }),
    );

    const winners = fileRace.filter((r) => !r.isError);
    const conflicts = fileRace.filter((r) => r.isError);
    expect(winners).toHaveLength(1);
    expect(conflicts).toHaveLength(WORKER_COUNT - 1);
    for (const loss of conflicts) {
      expect(loss.data.code).toBe("REVISION_CONFLICT");
    }

    const finalDoc = await primary.callOk<{ revision: number; body: string }>("folio_read", {
      case_id: c.id,
      filename: "shared.md",
    });
    expect(finalDoc.revision).toBe(2);
    expect(finalDoc.body).toContain(`winner-payload-${winners[0].idx}`);

    // 10 clients race to update Case metadata at expected_revision=1
    const caseRace = await Promise.all(
      clients.map(async (cli, idx) => {
        const res = await cli.callRaw("folio_update_case", {
          case_id: c.id,
          expected_revision: 1,
          title: `race-title-${idx}`,
        });
        const isError = Boolean((res as { isError?: boolean }).isError);
        const text = ((res as { content?: Array<{ text?: string }> }).content?.[0]?.text ?? "{}");
        return { idx, isError, data: JSON.parse(text) as { code?: string } };
      }),
    );

    expect(caseRace.filter((r) => !r.isError)).toHaveLength(1);
    const caseConflicts = caseRace.filter((r) => r.isError);
    expect(caseConflicts).toHaveLength(WORKER_COUNT - 1);
    for (const loss of caseConflicts) {
      expect(loss.data.code).toBe("REVISION_CONFLICT");
    }
  });

  it("allocates strictly contiguous, duplicate-free #1..#N entry numbers under concurrent ledger appends and never blocks independent free docs", async () => {
    const primary = clients[0];
    const c = await primary.callOk<{ id: string }>("folio_create_case", {
      title: `Concurrent Ledgers ${uniq("case")}`,
    });

    // 16 concurrent golden-order appends + 16 concurrent history appends
    const goResults = await Promise.all(
      Array.from({ length: LEDGER_WORKERS }, (_, i) =>
        clients[i % clients.length].callOk<{ entry: number }>("folio_add_golden_order", {
          case_id: c.id,
          title: `GO concurrent #${i}`,
          quote: `concurrent-go-quote-${i}`,
        }),
      ),
    );
    const goNums = goResults.map((r) => r.entry).sort((a, b) => a - b);
    expect(goNums).toEqual(Array.from({ length: LEDGER_WORKERS }, (_, i) => i + 1));

    const histResults = await Promise.all(
      Array.from({ length: LEDGER_WORKERS }, (_, i) =>
        clients[i % clients.length].callOk<{ entry: number }>("folio_append_history", {
          case_id: c.id,
          title: `History concurrent #${i}`,
          body: `concurrent-history-body-${i}`,
        }),
      ),
    );
    const histNums = histResults.map((r) => r.entry).sort((a, b) => a - b);
    expect(histNums).toEqual(Array.from({ length: LEDGER_WORKERS }, (_, i) => i + 1));

    // Concurrent writes to distinct free docs inside the same Case must all succeed
    const independentWrites = await Promise.all(
      clients.map((cli, idx) =>
        cli.callOk<{ revision: number }>("folio_write_doc", {
          case_id: c.id,
          filename: `independent-${idx}.md`,
          body: `independent doc ${idx}`,
        }),
      ),
    );
    expect(independentWrites.every((r) => r.revision === 1)).toBe(true);
  });
});
