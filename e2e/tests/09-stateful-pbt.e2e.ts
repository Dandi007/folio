import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getEnv, makeTempDbPath, uniq } from "./helpers/env.js";
import { extractCurrentRevision, FolioTestClient, type FolioWarning } from "./helpers/mcp-client.js";

/**
 * Pure in-memory Reference Oracle for a single Folio Case.
 * Used by fast-check model-based testing to verify real black-box Docker server behavior
 * across randomized interleaved command sequences (with automatic shrinking on failure).
 */
interface OracleFile {
  revision: number;
  body: string;
  deleted: boolean;
  snapshots: Map<number, string>;
}

interface OracleCase {
  caseId: string;
  title: string;
  archived: boolean;
  tags: string[];
  revision: number;
  files: Map<string, OracleFile>;
  goNextEntry: number;
  histNextEntry: number;
  goEntries: Array<{ entry: number; title: string; quote: string }>;
  histEntries: Array<{ entry: number; title: string; body: string }>;
}

interface RealSut {
  client: FolioTestClient;
  caseId: string;
}

const FREE_FILENAMES = ["alpha.md", "beta.md", "notes-中文.md"] as const;

function stripLineNumbers(numberedBody: string): string {
  const lines = numberedBody.split("\n");
  if (lines.every((l) => /^\s*\d+[:|\t]\s?/.test(l) || l === "")) {
    return lines.map((l) => l.replace(/^\s*\d+[:|\t]\s?/, "")).join("\n");
  }
  return numberedBody;
}

class UpdateCaseMetaCmd implements fc.AsyncCommand<OracleCase, RealSut> {
  constructor(
    private readonly newTitle: string,
    private readonly archived: boolean,
    private readonly tags: string[],
    private readonly useStaleRev: boolean,
  ) {}

  check(m: Readonly<OracleCase>): boolean {
    return !this.useStaleRev || m.revision > 1;
  }

  async run(m: OracleCase, r: RealSut): Promise<void> {
    if (this.useStaleRev) {
      const err = await r.client.callErr("folio_update_case", {
        case_id: r.caseId,
        expected_revision: m.revision - 1,
        title: this.newTitle,
      });
      expect(err.code).toBe("REVISION_CONFLICT");
      expect(extractCurrentRevision(err)).toBe(m.revision);
      return;
    }

    const res = await r.client.callOk<{ revision: number; archived: boolean; tags: string[] }>(
      "folio_update_case",
      {
        case_id: r.caseId,
        expected_revision: m.revision,
        title: this.newTitle,
        archived: this.archived,
        tags: this.tags,
      },
    );
    m.revision += 1;
    m.title = this.newTitle;
    m.archived = this.archived;
    m.tags = [...new Set(this.tags.map((t) => t.trim().toLowerCase()).filter(Boolean))].sort();

    expect(res.revision).toBe(m.revision);
    expect(res.archived).toBe(m.archived);
    expect([...res.tags].sort()).toEqual(m.tags);
  }

  toString(): string {
    return `UpdateCaseMeta(stale=${this.useStaleRev}, archived=${this.archived})`;
  }
}

class WriteFreeDocCmd implements fc.AsyncCommand<OracleCase, RealSut> {
  constructor(
    private readonly filename: string,
    private readonly content: string,
    private readonly forceStale: boolean,
  ) {}

  check(m: Readonly<OracleCase>): boolean {
    const f = m.files.get(this.filename);
    if (this.forceStale) return Boolean(f && !f.deleted);
    return true;
  }

  async run(m: OracleCase, r: RealSut): Promise<void> {
    const existing = m.files.get(this.filename);
    const alive = existing && !existing.deleted;

    if (this.forceStale && alive) {
      const err = await r.client.callErr("folio_write_doc", {
        case_id: r.caseId,
        filename: this.filename,
        expected_revision: existing.revision - 1,
        body: this.content,
      });
      expect(err.code).toBe("REVISION_CONFLICT");
      expect(extractCurrentRevision(err)).toBe(existing.revision);
      return;
    }

    const res = await r.client.callOk<{ revision: number; bytes: number }>("folio_write_doc", {
      case_id: r.caseId,
      filename: this.filename,
      body: this.content,
      ...(alive ? { expected_revision: existing.revision } : {}),
    });

    expect(res.bytes).toBe(Buffer.byteLength(this.content, "utf8"));
    if (alive) {
      expect(res.revision).toBe(existing.revision + 1);
      existing.revision = res.revision;
      existing.body = this.content;
      existing.snapshots.set(res.revision, this.content);
    } else {
      const snapshots = existing ? new Map(existing.snapshots) : new Map<number, string>();
      snapshots.set(res.revision, this.content);
      m.files.set(this.filename, {
        revision: res.revision,
        body: this.content,
        deleted: false,
        snapshots,
      });
    }
  }

  toString(): string {
    return `WriteFreeDoc(${this.filename}, stale=${this.forceStale})`;
  }
}

class EditFreeDocCmd implements fc.AsyncCommand<OracleCase, RealSut> {
  constructor(
    private readonly filename: string,
    private readonly suffix: string,
  ) {}

  check(m: Readonly<OracleCase>): boolean {
    const f = m.files.get(this.filename);
    return Boolean(f && !f.deleted && f.body.length > 0);
  }

  async run(m: OracleCase, r: RealSut): Promise<void> {
    const f = m.files.get(this.filename)!;
    const oldBody = f.body;
    const newBody = `${oldBody}\n${this.suffix}`;

    const res = await r.client.callOk<{ revision: number }>("folio_edit_doc", {
      case_id: r.caseId,
      filename: this.filename,
      expected_revision: f.revision,
      edits: [{ old: oldBody, new: newBody }],
    });

    expect(res.revision).toBe(f.revision + 1);
    f.revision = res.revision;
    f.body = newBody;
    f.snapshots.set(f.revision, newBody);
  }

  toString(): string {
    return `EditFreeDoc(${this.filename})`;
  }
}

class DeleteFreeDocCmd implements fc.AsyncCommand<OracleCase, RealSut> {
  constructor(private readonly filename: string) {}

  check(m: Readonly<OracleCase>): boolean {
    const f = m.files.get(this.filename);
    return Boolean(f && !f.deleted);
  }

  async run(m: OracleCase, r: RealSut): Promise<void> {
    const f = m.files.get(this.filename)!;
    await r.client.callOk("folio_delete_doc", {
      case_id: r.caseId,
      filename: this.filename,
      expected_revision: f.revision,
    });
    f.deleted = true;

    const readErr = await r.client.callErr("folio_read", {
      case_id: r.caseId,
      filename: this.filename,
    });
    expect(readErr.code).toBe("NOT_FOUND");
  }

  toString(): string {
    return `DeleteFreeDoc(${this.filename})`;
  }
}

class WriteIndexCmd implements fc.AsyncCommand<OracleCase, RealSut> {
  constructor(
    private readonly body: string,
    private readonly oversized: boolean,
  ) {}

  check(): boolean {
    return true;
  }

  async run(m: OracleCase, r: RealSut): Promise<void> {
    const idx = m.files.get("index.md")!;
    const payload = this.oversized ? `${this.body}\n${"详".repeat(2800)}` : this.body;
    const res = await r.client.callOk<{ revision: number; warnings?: FolioWarning[] }>("folio_write_doc", {
      case_id: r.caseId,
      filename: "index.md",
      expected_revision: idx.revision,
      body: payload,
    });

    expect(res.revision).toBe(idx.revision + 1);
    const hasWarn = Boolean(res.warnings?.some((w) => w.code === "INDEX_TOO_LARGE"));
    expect(hasWarn).toBe(Buffer.byteLength(payload, "utf8") > 8192);

    idx.revision = res.revision;
    idx.body = payload;
    idx.snapshots.set(idx.revision, payload);
  }

  toString(): string {
    return `WriteIndex(oversized=${this.oversized})`;
  }
}

class AddGoldenOrderCmd implements fc.AsyncCommand<OracleCase, RealSut> {
  constructor(
    private readonly title: string,
    private readonly quote: string,
    private readonly supersedeLatest: boolean,
  ) {}

  check(): boolean {
    return true;
  }

  async run(m: OracleCase, r: RealSut): Promise<void> {
    const canSupersede = this.supersedeLatest && m.goNextEntry > 1;
    const res = await r.client.callOk<{ entry: number; revision: number }>("folio_add_golden_order", {
      case_id: r.caseId,
      title: this.title,
      quote: this.quote,
      ...(canSupersede ? { supersedes: [m.goNextEntry - 1] } : {}),
    });
    expect(res.entry).toBe(m.goNextEntry);
    m.goEntries.push({ entry: res.entry, title: this.title, quote: this.quote });
    m.goNextEntry += 1;
    const goFile = m.files.get("golden-order.md")!;
    goFile.revision = res.revision;
  }

  toString(): string {
    return `AddGoldenOrder(supersede=${this.supersedeLatest})`;
  }
}

class AppendHistoryCmd implements fc.AsyncCommand<OracleCase, RealSut> {
  constructor(
    private readonly title: string,
    private readonly body: string,
  ) {}

  check(): boolean {
    return true;
  }

  async run(m: OracleCase, r: RealSut): Promise<void> {
    const res = await r.client.callOk<{ entry: number; revision: number }>("folio_append_history", {
      case_id: r.caseId,
      title: this.title,
      body: this.body,
    });
    expect(res.entry).toBe(m.histNextEntry);
    m.histEntries.push({ entry: res.entry, title: this.title, body: this.body });
    m.histNextEntry += 1;
    const hFile = m.files.get("history.md")!;
    hFile.revision = res.revision;
  }

  toString(): string {
    return `AppendHistory()`;
  }
}

class VerifyStateInvariantCmd implements fc.AsyncCommand<OracleCase, RealSut> {
  check(): boolean {
    return true;
  }

  async run(m: OracleCase, r: RealSut): Promise<void> {
    // 1) Listed files must match all alive files in the oracle
    const listed = await r.client.callOk<{ files: Array<{ filename: string; revision: number }> }>(
      "folio_list",
      { case_id: r.caseId },
    );
    const expectedAlive = [...m.files.entries()]
      .filter(([, f]) => !f.deleted)
      .map(([name]) => name)
      .sort();
    expect(listed.files.map((f) => f.filename).sort()).toEqual(expectedAlive);

    // 2) Case archived flag must match oracle (INV-4: file ops never clear archived)
    const casesList = await r.client.callOk<{ cases: Array<{ id: string; archived: boolean; revision: number }> }>(
      "folio_list",
      { include_archived: true, limit: 100 },
    );
    const found = casesList.cases.find((c) => c.id === r.caseId);
    expect(found).toBeDefined();
    expect(found!.archived).toBe(m.archived);
    expect(found!.revision).toBe(m.revision);

    // 3) Spot-check latest content and earliest snapshot of each alive free doc
    for (const [name, oracleFile] of m.files.entries()) {
      if (name === "golden-order.md" || name === "history.md" || oracleFile.deleted) continue;
      const latest = await r.client.callOk<{ revision: number; body: string }>("folio_read", {
        case_id: r.caseId,
        filename: name,
        start_line: 1,
        end_line: 400,
      });
      expect(latest.revision).toBe(oracleFile.revision);
      expect(stripLineNumbers(latest.body)).toBe(oracleFile.body);

      const firstSnap = oracleFile.snapshots.entries().next().value as [number, string] | undefined;
      if (firstSnap) {
        const snapRead = await r.client.callOk<{ revision: number; body: string }>("folio_read", {
          case_id: r.caseId,
          filename: name,
          at_revision: firstSnap[0],
          start_line: 1,
          end_line: 400,
        });
        expect(snapRead.revision).toBe(firstSnap[0]);
        expect(stripLineNumbers(snapRead.body)).toBe(firstSnap[1]);
      }
    }

    // 4) Verify persisted ledger bodies actually contain every appended entry number, title, and content
    if (m.goEntries.length > 0) {
      const goRead = await r.client.callOk<{ revision: number; body: string }>("folio_read", {
        case_id: r.caseId,
        filename: "golden-order.md",
        start_line: 1,
        end_line: 2000,
      });
      expect(goRead.revision).toBe(m.files.get("golden-order.md")!.revision);
      for (const e of m.goEntries) {
        expect(goRead.body).toContain(`#${e.entry} ${e.title}`);
        expect(goRead.body).toContain(e.quote);
      }
    }
    if (m.histEntries.length > 0) {
      const histRead = await r.client.callOk<{ revision: number; body: string }>("folio_read", {
        case_id: r.caseId,
        filename: "history.md",
        start_line: 1,
        end_line: 2000,
      });
      expect(histRead.revision).toBe(m.files.get("history.md")!.revision);
      for (const e of m.histEntries) {
        expect(histRead.body).toContain(`#${e.entry} ${e.title}`);
        for (const line of e.body.split("\n")) {
          expect(histRead.body).toContain(line);
        }
      }
    }
  }

  toString(): string {
    return "VerifyStateInvariant()";
  }
}

describe("09. Black-Box Stateful Model-Based Testing (fast-check vs Live Server)", () => {
  const env = getEnv();
  const stdioDb = env.transport === "stdio" ? makeTempDbPath("09-pbt-") : undefined;
  let client: FolioTestClient;

  beforeAll(async () => {
    client = await FolioTestClient.connect({ stdioDbPath: stdioDb, clientName: "e2e-09-stateful-pbt" });
  });

  afterAll(async () => {
    await client?.close();
  });

  it("matches the pure in-memory Reference Oracle across randomized interleaved command sequences", async () => {
    const safeTokenArb = fc.stringMatching(/^[a-zA-Z0-9_-]{3,16}$/);
    const filenameArb = fc.constantFrom(...FREE_FILENAMES);
    const bodyArb = fc
      .tuple(safeTokenArb, fc.constantFrom("英文段落", "中文内容", "emoji🚀"))
      .map(([tok, tag]) => `line-${tok}\n${tag}-${tok}`);

    const commandsArb = fc.commands(
      [
        fc
          .tuple(
            safeTokenArb.map((s) => `Title-${s}`),
            fc.boolean(),
            fc.array(safeTokenArb, { minLength: 0, maxLength: 3 }),
            fc.boolean(),
          )
          .map(([t, arch, tags, stale]) => new UpdateCaseMetaCmd(t, arch, tags, stale)),
        fc
          .tuple(filenameArb, bodyArb, fc.boolean())
          .map(([fn, body, stale]) => new WriteFreeDocCmd(fn, body, stale)),
        fc.tuple(filenameArb, safeTokenArb).map(([fn, suf]) => new EditFreeDocCmd(fn, `edit-${suf}`)),
        filenameArb.map((fn) => new DeleteFreeDocCmd(fn)),
        fc.tuple(bodyArb, fc.boolean()).map(([body, oversized]) => new WriteIndexCmd(body, oversized)),
        fc
          .tuple(safeTokenArb, safeTokenArb, fc.boolean())
          .map(([t, q, sup]) => new AddGoldenOrderCmd(`Rule-${t}`, `Quote-${q}`, sup)),
        fc
          .tuple(safeTokenArb, bodyArb)
          .map(([t, b]) => new AppendHistoryCmd(`Step-${t}`, b)),
        fc.constant(new VerifyStateInvariantCmd()),
      ],
      { maxCommands: 60, size: "max" },
    );

    await fc.assert(
      fc.asyncProperty(commandsArb, async (cmds) => {
        const initIndex = `# PBT Case\ninitial-index-${uniq("pbt")}`;
        const created = await client.callOk<{ id: string; title: string; revision: number }>(
          "folio_create_case",
          {
            title: `PBT ${uniq("case")}`,
            index_body: initIndex,
            tags: ["pbt"],
          },
        );

        const oracle: OracleCase = {
          caseId: created.id,
          title: created.title,
          archived: false,
          tags: ["pbt"],
          revision: 1,
          files: new Map<string, OracleFile>([
            ["index.md", { revision: 1, body: initIndex, deleted: false, snapshots: new Map([[1, initIndex]]) }],
            ["golden-order.md", { revision: 1, body: "", deleted: false, snapshots: new Map() }],
            ["history.md", { revision: 1, body: "", deleted: false, snapshots: new Map() }],
          ]),
          goNextEntry: 1,
          histNextEntry: 1,
          goEntries: [],
          histEntries: [],
        };

        await fc.asyncModelRun(
          () => ({ model: oracle, real: { client, caseId: created.id } }),
          cmds,
        );
        // Final full invariant verification after each sequence
        await new VerifyStateInvariantCmd().run(oracle, { client, caseId: created.id });
      }),
      { numRuns: 5, verbose: true },
    );
  }, 60_000);
});
