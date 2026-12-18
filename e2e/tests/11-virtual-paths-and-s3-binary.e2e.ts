import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getEnv, uniq } from "./helpers/env.js";
import { FolioTestClient } from "./helpers/mcp-client.js";

function sha256(buf: Uint8Array): string {
  return createHash("sha256").update(buf).digest("hex");
}

function encodeFileUrl(baseUrl: string, caseId: string, remotePath: string, query = ""): string {
  const encodedPath = remotePath
    .split("/")
    .map((s) => encodeURIComponent(s))
    .join("/");
  return `${baseUrl}/v1/cases/${encodeURIComponent(caseId)}/files/${encodedPath}${query}`;
}

function rawHttpPutStatus(baseUrl: string, rawPath: string, token: string, body: Buffer): Promise<number> {
  const u = new URL(baseUrl);
  return new Promise<number>((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: u.hostname,
        port: Number(u.port || 80),
        method: "PUT",
        path: rawPath,
        headers: {
          authorization: `Bearer ${token}`,
          "content-length": String(body.byteLength),
        },
      },
      (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode ?? 0));
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

describe("11. S3-Style Virtual Relative Paths & S3-Backed Binary Files", () => {
  const env = getEnv();
  let clientAWrite: FolioTestClient;
  let clientARead: FolioTestClient;
  let clientBWrite: FolioTestClient;

  beforeAll(async () => {
    clientAWrite = await FolioTestClient.connect({
      transport: env.transport,
      token: env.tokenAWrite,
      clientName: "e2e-11-a-write",
    });
    if (env.transport === "http") {
      clientARead = await FolioTestClient.connect({
        transport: "http",
        token: env.tokenARead,
        clientName: "e2e-11-a-read",
      });
      clientBWrite = await FolioTestClient.connect({
        transport: "http",
        token: env.tokenBWrite,
        clientName: "e2e-11-b-write",
      });
    }
  });

  afterAll(async () => {
    await clientAWrite?.close();
    await clientARead?.close();
    await clientBWrite?.close();
  });

  it("supports S3-style virtual relative paths, exact literal prefix filtering, and root-only first-class guardrails", async () => {
    const c = await clientAWrite.callOk<{ id: string }>("folio_create_case", {
      title: `Virtual Paths ${uniq("vp")}`,
    });

    const nestedDocs = [
      { filename: "phase4/inputs/C1.md", body: "input c1 doc" },
      { filename: "phase4/draft/C1.md", body: "draft c1 doc" },
      { filename: "100%_raw/a_b/note.md", body: "literal percent and underscore" },
      { filename: "1000_raw/other.md", body: "must not match 100%_" },
      { filename: "中文目录/2026/架构记录.md", body: "中文虚拟路径" },
      { filename: "📷/caption.txt", body: "astral unicode prefix" },
      { filename: "sub/index.md", body: "nested index is a free doc" },
      { filename: "sub/golden-order.md", body: "nested golden-order is a free doc" },
    ];

    for (const d of nestedDocs) {
      const w = await clientAWrite.callOk<{ revision: number }>("folio_write_doc", {
        case_id: c.id,
        filename: d.filename,
        body: d.body,
      });
      expect(w.revision).toBe(1);
    }

    // Nested sub/index.md and sub/golden-order.md are normal free docs (editable & deletable), while root citizens remain protected
    const editedNested = await clientAWrite.callOk<{ revision: number }>("folio_edit_doc", {
      case_id: c.id,
      filename: "sub/golden-order.md",
      expected_revision: 1,
      edits: [{ old: "free doc", new: "normal free doc" }],
    });
    expect(editedNested.revision).toBe(2);
    await clientAWrite.callOk("folio_delete_doc", {
      case_id: c.id,
      filename: "sub/index.md",
      expected_revision: 1,
    });

    // Prefix filtering: exact literal matching (no SQL LIKE wildcards, UTF-8 astral safe)
    const phase4 = await clientAWrite.callOk<{
      files: Array<{ filename: string; content_kind: string; mime_type: string }>;
    }>("folio_list", { case_id: c.id, prefix: "phase4/" });
    expect(phase4.files.map((f) => f.filename)).toEqual(["phase4/draft/C1.md", "phase4/inputs/C1.md"]);
    expect(phase4.files.every((f) => f.content_kind === "text")).toBe(true);

    const pct = await clientAWrite.callOk<{ files: Array<{ filename: string }> }>("folio_list", {
      case_id: c.id,
      prefix: "100%_",
    });
    expect(pct.files.map((f) => f.filename)).toEqual(["100%_raw/a_b/note.md"]);

    const emoji = await clientAWrite.callOk<{ files: Array<{ filename: string }> }>("folio_list", {
      case_id: c.id,
      prefix: "📷/",
    });
    expect(emoji.files.map((f) => f.filename)).toEqual(["📷/caption.txt"]);

    // prefix without case_id and malformed prefixes rejected
    expect((await clientAWrite.callErr("folio_list", { prefix: "phase4/" })).code).toBe("INVALID_INPUT");
    for (const bad of ["", "/", "/phase4", "phase4//inputs", "../escape", "a\\b"]) {
      expect((await clientAWrite.callErr("folio_list", { case_id: c.id, prefix: bad })).code).toBe("INVALID_INPUT");
    }
  });

  it("handles HTTP streaming binary PUT/GET/DELETE, CAS, at_revision snapshots, MCP metadata, search, auth, traversal guards, and CLI asset commands", async () => {
    if (env.transport !== "http") return;

    const c = await clientAWrite.callOk<{ id: string }>("folio_create_case", {
      title: `S3 Binary Artifacts ${uniq("bin")}`,
      tags: ["binary", "render"],
    });
    const mem = await clientAWrite.callOk<{ id: string }>("folio_create_case", {
      title: `Memory Guard ${uniq("mem")}`,
      kind: "memory",
    });

    // Also create a text doc to verify raw GET on text + cross-kind guard
    await clientAWrite.callOk("folio_write_doc", {
      case_id: c.id,
      filename: "phase4/readme.md",
      body: "# Phase 4\nhello raw text\n",
    });

    // 1. PUT binary rev 1 (with PNG header + NUL bytes)
    const pngV1 = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]),
      randomBytes(8192),
    ]);
    const sha1 = sha256(pngV1);
    const binPath = "phase4/inputs/渲染图_C1.png";

    const put1 = await fetch(encodeFileUrl(env.baseUrl, c.id, binPath), {
      method: "PUT",
      headers: {
        authorization: `Bearer ${env.tokenAWrite}`,
        "content-type": "image/png",
      },
      body: pngV1,
    });
    expect(put1.status).toBe(200);
    const r1 = (await put1.json()) as Record<string, unknown>;
    expect(r1["content_kind"]).toBe("binary");
    expect(r1["mime_type"]).toBe("image/png");
    expect(r1["bytes"]).toBe(pngV1.byteLength);
    expect(r1["sha256"]).toBe(sha1);
    expect(r1["revision"]).toBe(1);

    // 2. MCP folio_list exposes content_kind / mime_type / sha256
    const listed = await clientARead.callOk<{
      files: Array<{ filename: string; content_kind: string; mime_type: string; sha256: string | null; bytes: number }>;
    }>("folio_list", { case_id: c.id, prefix: "phase4/inputs/" });
    expect(listed.files).toHaveLength(1);
    expect(listed.files[0]?.filename).toBe(binPath);
    expect(listed.files[0]?.content_kind).toBe("binary");
    expect(listed.files[0]?.mime_type).toBe("image/png");
    expect(listed.files[0]?.sha256).toBe(sha1);

    // 3. MCP folio_read on binary returns structured metadata + download_path (NOT raw bytes / base64)
    const mcpReadBin = await clientARead.callOk<Record<string, unknown>>("folio_read", {
      case_id: c.id,
      filename: binPath,
    });
    expect(mcpReadBin["content_kind"]).toBe("binary");
    expect(mcpReadBin["sha256"]).toBe(sha1);
    expect(mcpReadBin["bytes"]).toBe(pngV1.byteLength);
    expect(typeof mcpReadBin["download_path"]).toBe("string");

    // 4. HTTP GET using download_path with read-only token returns exact bytes & headers
    const get1 = await fetch(`${env.baseUrl}${String(mcpReadBin["download_path"])}`, {
      headers: { authorization: `Bearer ${env.tokenARead}` },
    });
    expect(get1.status).toBe(200);
    expect(get1.headers.get("content-type")).toBe("image/png");
    expect(get1.headers.get("x-folio-revision")).toBe("1");
    expect(get1.headers.get("x-folio-content-kind")).toBe("binary");
    expect(get1.headers.get("x-folio-sha256")).toBe(sha1);
    expect(get1.headers.get("etag")).toBe(`"${sha1}"`);
    expect(Buffer.from(await get1.arrayBuffer())).toEqual(pngV1);

    // 4b. HTTP GET on text file returns exact UTF-8 bytes
    const getText = await fetch(encodeFileUrl(env.baseUrl, c.id, "phase4/readme.md"), {
      headers: { authorization: `Bearer ${env.tokenARead}` },
    });
    expect(getText.status).toBe(200);
    expect(getText.headers.get("x-folio-content-kind")).toBe("text");
    expect(await getText.text()).toBe("# Phase 4\nhello raw text\n");

    // 5. MCP folio_search finds binary file by filename without crashing
    const searchHits = await clientARead.callOk<{ hits: Array<{ filename: string; line: number }> }>("folio_search", {
      q: "渲染图_C1.png",
      case_id: c.id,
    });
    expect(searchHits.hits.some((h) => h.filename === binPath && h.line === 0)).toBe(true);

    // 6. CAS enforcement on PUT (missing rev -> 409, conflicting If-Match -> 400, valid If-Match -> rev 2)
    const stalePut = await fetch(encodeFileUrl(env.baseUrl, c.id, binPath), {
      method: "PUT",
      headers: { authorization: `Bearer ${env.tokenAWrite}`, "content-type": "image/png" },
      body: pngV1,
    });
    expect(stalePut.status).toBe(409);

    const conflictHeaderPut = await fetch(encodeFileUrl(env.baseUrl, c.id, binPath, "?expected_revision=1"), {
      method: "PUT",
      headers: { authorization: `Bearer ${env.tokenAWrite}`, "if-match": "\"2\"" },
      body: pngV1,
    });
    expect(conflictHeaderPut.status).toBe(400);

    // Weak If-Match validator W/"1" MUST be rejected with 400
    const weakIfMatchPut = await fetch(encodeFileUrl(env.baseUrl, c.id, binPath), {
      method: "PUT",
      headers: { authorization: `Bearer ${env.tokenAWrite}`, "if-match": "W/\"1\"" },
      body: pngV1,
    });
    expect(weakIfMatchPut.status).toBe(400);

    const pngV2 = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]), randomBytes(12288)]);
    const sha2 = sha256(pngV2);
    const put2 = await fetch(encodeFileUrl(env.baseUrl, c.id, binPath), {
      method: "PUT",
      headers: {
        authorization: `Bearer ${env.tokenAWrite}`,
        "content-type": "image/png",
        "if-match": "\"1\"",
      },
      body: pngV2,
    });
    expect(put2.status).toBe(200);
    expect(((await put2.json()) as Record<string, unknown>)["revision"]).toBe(2);

    // 7. Auth & tenant isolation: read-only cannot PUT/DELETE, tenant B gets 404, unauth gets 401
    expect(
      (
        await fetch(encodeFileUrl(env.baseUrl, c.id, "phase4/denied.bin"), {
          method: "PUT",
          headers: { authorization: `Bearer ${env.tokenARead}` },
          body: Buffer.from("nope"),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(encodeFileUrl(env.baseUrl, c.id, binPath, "?expected_revision=2"), {
          method: "DELETE",
          headers: { authorization: `Bearer ${env.tokenARead}` },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(encodeFileUrl(env.baseUrl, c.id, binPath), {
          headers: { authorization: `Bearer ${env.tokenBWrite}` },
        })
      ).status,
    ).toBe(404);
    expect((await fetch(encodeFileUrl(env.baseUrl, c.id, binPath))).status).toBe(401);
    expect(
      (
        await fetch(encodeFileUrl(env.baseUrl, c.id, binPath), {
          headers: { authorization: `Bearer ${env.tokenRevoked}` },
        })
      ).status,
    ).toBe(401);

    // 8. First-class citizens, Memory Card, Cross-Kind, Size limit, and Path Traversal guardrails
    expect(
      (
        await fetch(encodeFileUrl(env.baseUrl, c.id, "index.md", "?expected_revision=1"), {
          method: "PUT",
          headers: { authorization: `Bearer ${env.tokenAWrite}` },
          body: Buffer.from("bin"),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(encodeFileUrl(env.baseUrl, c.id, "golden-order.md"), {
          method: "PUT",
          headers: { authorization: `Bearer ${env.tokenAWrite}` },
          body: Buffer.from("bin"),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(encodeFileUrl(env.baseUrl, mem.id, "extra.bin"), {
          method: "PUT",
          headers: { authorization: `Bearer ${env.tokenAWrite}` },
          body: Buffer.from("bin"),
        })
      ).status,
    ).toBe(400);

    // Cross-kind guardrails
    expect(
      (
        await clientAWrite.callErr("folio_write_doc", {
          case_id: c.id,
          filename: binPath,
          body: "overwrite binary with text",
          expected_revision: 2,
        })
      ).code,
    ).toBe("CONTENT_KIND_MISMATCH");
    expect(
      (
        await clientAWrite.callErr("folio_edit_doc", {
          case_id: c.id,
          filename: binPath,
          expected_revision: 2,
          edits: [{ old: "a", new: "b" }],
        })
      ).code,
    ).toBe("BINARY_FILE");
    expect(
      (
        await fetch(encodeFileUrl(env.baseUrl, c.id, "phase4/readme.md", "?expected_revision=1"), {
          method: "PUT",
          headers: { authorization: `Bearer ${env.tokenAWrite}` },
          body: Buffer.from([0, 1, 2]),
        })
      ).status,
    ).toBe(409);

    // Path traversal & encoded %2F attacks rejected with 400 (raw wire-level path so client URL parser does not normalize '..')
    for (const rawBad of [
      `/v1/cases/${c.id}/files/a/../b.bin`,
      `/v1/cases/${c.id}/files/..%2Fescape.bin`,
      `/v1/cases/${c.id}/files/a%2Fb.bin`,
      `/v1/cases/${c.id}/files/sub/`,
      `/v1/cases/${c.id}/files/a//b.bin`,
    ]) {
      const badStatus = await rawHttpPutStatus(env.baseUrl, rawBad, env.tokenAWrite, Buffer.from("bad"));
      expect(badStatus, `expected 400 for ${rawBad}`).toBe(400);
    }

    // Oversized binary (>1 MiB configured in E2E) rejected with 413 for BOTH fixed Content-Length AND chunked transfer
    const tooBig = await fetch(encodeFileUrl(env.baseUrl, c.id, "phase4/huge.bin"), {
      method: "PUT",
      headers: { authorization: `Bearer ${env.tokenAWrite}` },
      body: Buffer.alloc(1024 * 1024 + 16),
    });
    expect(tooBig.status).toBe(413);

    const chunkedTooBigStream = new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.enqueue(Buffer.alloc(512 * 1024));
        ctrl.enqueue(Buffer.alloc(512 * 1024 + 32));
        ctrl.close();
      },
    });
    const chunkedTooBig = await fetch(encodeFileUrl(env.baseUrl, c.id, "phase4/huge-chunked.bin"), {
      method: "PUT",
      headers: { authorization: `Bearer ${env.tokenAWrite}`, "content-type": "application/octet-stream" },
      body: chunkedTooBigStream,
      duplex: "half",
    } as RequestInit & { duplex: "half" });
    expect(chunkedTooBig.status).toBe(413);

    // 9. DELETE binary file -> hidden from live GET, BOTH rev 1 & rev 2 remain readable via at_revision!
    const delRes = await fetch(encodeFileUrl(env.baseUrl, c.id, binPath, "?expected_revision=2"), {
      method: "DELETE",
      headers: { authorization: `Bearer ${env.tokenAWrite}` },
    });
    expect(delRes.status).toBe(200);

    expect(
      (await fetch(encodeFileUrl(env.baseUrl, c.id, binPath), { headers: { authorization: `Bearer ${env.tokenARead}` } })).status,
    ).toBe(404);

    const snap1 = await fetch(encodeFileUrl(env.baseUrl, c.id, binPath, "?at_revision=1"), {
      headers: { authorization: `Bearer ${env.tokenARead}` },
    });
    expect(snap1.status).toBe(200);
    expect(Buffer.from(await snap1.arrayBuffer())).toEqual(pngV1);

    const snap2 = await fetch(encodeFileUrl(env.baseUrl, c.id, binPath, "?at_revision=2"), {
      headers: { authorization: `Bearer ${env.tokenARead}` },
    });
    expect(snap2.status).toBe(200);
    expect(Buffer.from(await snap2.arrayBuffer())).toEqual(pngV2);

    // MCP folio_read(at_revision=1) on deleted binary returns metadata & download_path
    const mcpSnap1 = await clientARead.callOk<Record<string, unknown>>("folio_read", {
      case_id: c.id,
      filename: binPath,
      at_revision: 1,
    });
    expect(mcpSnap1["content_kind"]).toBe("binary");
    expect(mcpSnap1["revision"]).toBe(1);
    expect(mcpSnap1["sha256"]).toBe(sha1);

    // 10. Companion CLI: folio-cli asset put & asset get roundtrip with SHA-256 verification
    const cliTmp = mkdtempSync(join(tmpdir(), "folio-cli-asset-"));
    try {
      const cliBin = join(env.stdioBin, "..", "cli.js");
      const srcFile = join(cliTmp, "upload.png");
      const dstFile = join(cliTmp, "downloaded.png");
      const payload = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]), randomBytes(4096)]);
      writeFileSync(srcFile, payload);

      const putOut = JSON.parse(
        execFileSync(
          "node",
          [cliBin, "asset", "put", c.id, "cli/sample.png", srcFile, "--url", env.baseUrl, "--token", env.tokenAWrite, "--json"],
          { encoding: "utf8" },
        ),
      ) as Record<string, unknown>;
      expect(putOut["revision"]).toBe(1);
      expect(putOut["mime_type"]).toBe("image/png");
      expect(putOut["sha256"]).toBe(sha256(payload));

      const getOut = JSON.parse(
        execFileSync(
          "node",
          [cliBin, "asset", "get", c.id, "cli/sample.png", dstFile, "--url", env.baseUrl, "--token", env.tokenARead, "--json"],
          { encoding: "utf8" },
        ),
      ) as Record<string, unknown>;
      expect(getOut["ok"]).toBe(true);
      expect(getOut["sha256"]).toBe(sha256(payload));
      expect(readFileSync(dstFile)).toEqual(payload);
    } finally {
      rmSync(cliTmp, { recursive: true, force: true });
    }
  });
});
