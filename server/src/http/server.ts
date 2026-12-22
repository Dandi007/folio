import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import { VellumError } from "@dandi007/vellum";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { TokenAuth } from "../auth.js";
import { createFolioMcpServer, invokeTool } from "../mcp/server.js";
import type { FolioService } from "../service.js";
import { FolioError, type ActorContext, type FolioErrorCode } from "../types.js";
import { DEFAULT_MAX_BINARY_BYTES } from "../validation.js";

const MAX_HTTP_BODY_BYTES = Number(process.env.FOLIO_MAX_HTTP_BODY_BYTES ?? 4 * 1024 * 1024);
const CASE_ROUTES = new Map([
  ["/v1/cases/create", "folio_create_case"],
  ["/v1/cases/list", "folio_list"],
  ["/v1/cases/update", "folio_update_case"],
]);
const CASE_FILE_ROUTE_RE = /^\/v1\/cases\/([^/]+)\/files\/(.+)$/;

function sendJson(res: ServerResponse, status: number, payload: Record<string, unknown>, extraHeaders?: Record<string, string>): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", ...(extraHeaders ?? {}) });
  res.end(JSON.stringify(payload));
}

function folioErrorToHttpStatus(code: FolioErrorCode): number {
  switch (code) {
    case "NOT_FOUND":
      return 404;
    case "FORBIDDEN":
    case "PROTECTED_FILE":
    case "APPEND_ONLY":
      return 403;
    case "REVISION_CONFLICT":
    case "CONTENT_KIND_MISMATCH":
    case "BINARY_FILE":
      return 409;
    case "STORAGE_UNAVAILABLE":
      return 503;
    default:
      return 400;
  }
}

function parseCaseFileRoute(pathname: string): { caseId: string; filename: string } | null {
  const m = CASE_FILE_ROUTE_RE.exec(pathname);
  if (!m) return null;
  let caseId: string;
  try {
    caseId = decodeURIComponent(m[1]);
  } catch {
    throw new FolioError("INVALID_INPUT", "Invalid URL encoding in case_id");
  }
  const rawSegments = m[2].split("/");
  const decodedSegments: string[] = [];
  for (const rawSeg of rawSegments) {
    let seg: string;
    try {
      seg = decodeURIComponent(rawSeg);
    } catch {
      throw new FolioError("INVALID_INPUT", "Invalid URL encoding in filename path");
    }
    if (seg.includes("/")) {
      throw new FolioError("INVALID_INPUT", "Encoded '/' (%2F) inside a path segment is not allowed");
    }
    decodedSegments.push(seg);
  }
  return { caseId, filename: decodedSegments.join("/") };
}

function parseOptionalIntParam(raw: string | null, name: string): number | undefined {
  if (raw === null) return undefined;
  if (!/^-?\d+$/.test(raw.trim())) {
    throw new FolioError("INVALID_INPUT", `${name} must be an integer`);
  }
  const n = Number(raw.trim());
  if (!Number.isSafeInteger(n)) {
    throw new FolioError("INVALID_INPUT", `${name} must be a safe integer`);
  }
  return n;
}

function parseIfMatchRevision(header: string | string[] | undefined): number | undefined {
  if (header === undefined) return undefined;
  const raw = (Array.isArray(header) ? header[0] : header)?.trim();
  if (!raw) return undefined;
  if (raw.startsWith("W/") || raw.startsWith("w/")) {
    throw new FolioError("INVALID_INPUT", "Weak If-Match revision validators are not accepted; pass an integer revision");
  }
  const unquoted = raw.startsWith("\"") && raw.endsWith("\"") && raw.length >= 2 ? raw.slice(1, -1) : raw;
  if (!/^-?\d+$/.test(unquoted)) {
    throw new FolioError("INVALID_INPUT", "If-Match header must be an integer revision");
  }
  const n = Number(unquoted);
  if (!Number.isSafeInteger(n)) {
    throw new FolioError("INVALID_INPUT", "If-Match header must be a safe integer revision");
  }
  return n;
}

async function readJsonBody(req: IncomingMessage): Promise<{ ok: true; value: unknown } | { ok: false; status: number; message: string }> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_HTTP_BODY_BYTES) {
      return { ok: false, status: 413, message: `Request body exceeds ${MAX_HTTP_BODY_BYTES} bytes` };
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (raw.length === 0) {
    return { ok: false, status: 400, message: "Empty request body" };
  }
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch {
    return { ok: false, status: 400, message: "Malformed JSON request body" };
  }
}

class PayloadTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PayloadTooLargeError";
  }
}

async function* reqToUint8Stream(req: IncomingMessage, maxBytes: number): AsyncIterable<Uint8Array> {
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > maxBytes) {
      throw new PayloadTooLargeError(`Binary payload exceeds limit of ${maxBytes} bytes`);
    }
    yield buf;
  }
}

async function writeChunkWithBackpressure(res: ServerResponse, chunk: Uint8Array, isAborted: () => boolean): Promise<boolean> {
  if (isAborted()) return false;
  if (res.write(chunk)) return true;
  await new Promise<void>((resolve) => {
    const done = () => {
      res.off("drain", done);
      res.off("close", done);
      resolve();
    };
    res.once("drain", done);
    res.once("close", done);
  });
  return !isAborted();
}

export interface HttpServerOptions {
  service: FolioService;
  auth: TokenAuth;
  authMode: "token" | "local";
  defaultActor?: ActorContext;
  maxBinaryBytes?: number;
}

export function createFolioHttpServer(opts: HttpServerOptions): HttpServer {
  const fallbackActor: ActorContext = opts.defaultActor ?? {
    tenant: "local",
    actor: "local",
    scope: "write",
  };
  const maxBinaryBytes = opts.maxBinaryBytes ?? DEFAULT_MAX_BINARY_BYTES;

  return createServer(async (req, res) => {
    try {
      const rawUrl = req.url ?? "/";
      const rawPathname = rawUrl.split("?")[0] || "/";
      const url = new URL(rawUrl, "http://localhost");

      if (url.pathname === "/healthz" && req.method === "GET") {
        sendJson(res, 200, { ok: true, status: "healthy" });
        return;
      }

      const isMemoryIndexJson = rawPathname === "/v1/memory/index";
      const isMemoryIndexMd = rawPathname === "/v1/memory/index.md";
      const caseTool = CASE_ROUTES.get(rawPathname);
      const isCaseFileRoute = CASE_FILE_ROUTE_RE.test(rawPathname);
      if (rawPathname !== "/mcp" && !isMemoryIndexJson && !isMemoryIndexMd && !isCaseFileRoute && !caseTool) {
        sendJson(res, 404, { error: "NOT_FOUND", message: "Route not found" });
        return;
      }

      // Authenticate Bearer token in multi-tenant token mode
      let actor: ActorContext;
      if (opts.authMode === "token") {
        const resolved = await opts.auth.authenticateBearer(req.headers["authorization"]);
        if (!resolved) {
          sendJson(res, 401, { error: "UNAUTHORIZED", message: "Missing, invalid, expired, or revoked Bearer token" });
          return;
        }
        actor = resolved;
      } else {
        actor = fallbackActor;
      }

      if (caseTool) {
        if (req.method !== "POST") {
          sendJson(res, 405, { error: "METHOD_NOT_ALLOWED", message: "Use POST" }, { allow: "POST" });
          return;
        }
        const body = await readJsonBody(req);
        if (!body.ok) {
          sendJson(res, body.status, { code: "INVALID_INPUT", message: body.message });
          return;
        }
        sendJson(res, 200, await invokeTool(opts.service, actor, caseTool, body.value));
        return;
      }

      if (isMemoryIndexJson || isMemoryIndexMd) {
        if (req.method !== "GET") {
          sendJson(res, 405, { error: "METHOD_NOT_ALLOWED", message: `Use GET ${url.pathname}` });
          return;
        }
        const idx = await opts.service.getMemoryIndex(actor);
        if (isMemoryIndexMd) {
          res.writeHead(200, { "content-type": "text/markdown; charset=utf-8" });
          res.end(`${idx.markdown}\n`);
          return;
        }
        sendJson(res, 200, idx.hook_payload);
        return;
      }

      if (isCaseFileRoute) {
        const route = parseCaseFileRoute(rawPathname)!;
        if (req.method === "PUT") {
          const queryRev = parseOptionalIntParam(url.searchParams.get("expected_revision"), "expected_revision");
          const ifMatchRev = parseIfMatchRevision(req.headers["if-match"]);
          if (queryRev !== undefined && ifMatchRev !== undefined && queryRev !== ifMatchRev) {
            throw new FolioError("INVALID_INPUT", "expected_revision query parameter disagrees with If-Match header");
          }
          const expectedRevision = queryRev ?? ifMatchRev;

          const rawLen = req.headers["content-length"];
          if (typeof rawLen === "string" && /^\d+$/.test(rawLen.trim())) {
            const declaredBytes = Number(rawLen.trim());
            if (declaredBytes > maxBinaryBytes) {
              sendJson(
                res,
                413,
                {
                  code: "INVALID_INPUT",
                  message: `Binary payload ${declaredBytes} bytes exceeds limit of ${maxBinaryBytes} bytes`,
                },
                { connection: "close" },
              );
              return;
            }
          }

          const contentTypeHeader =
            typeof req.headers["content-type"] === "string" && req.headers["content-type"].trim().length > 0
              ? req.headers["content-type"].trim()
              : undefined;
          const receipt = await opts.service.writeBinaryDoc(actor, {
            case_id: route.caseId,
            filename: route.filename,
            data: reqToUint8Stream(req, maxBinaryBytes),
            ...(contentTypeHeader !== undefined ? { mime_type: contentTypeHeader } : {}),
            ...(expectedRevision !== undefined ? { expected_revision: expectedRevision } : {}),
          });
          sendJson(res, 200, receipt);
          return;
        }

        if (req.method === "GET") {
          const atRevision = parseOptionalIntParam(url.searchParams.get("at_revision"), "at_revision");
          let aborted = res.destroyed || req.destroyed;
          let activeReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
          const onClose = () => {
            aborted = true;
            if (activeReader) {
              void activeReader.cancel().catch(() => {});
            }
          };
          res.once("close", onClose);
          req.once("aborted", onClose);
          try {
            const file = await opts.service.readRawFile(actor, {
              case_id: route.caseId,
              filename: route.filename,
              ...(atRevision !== undefined ? { at_revision: atRevision } : {}),
            });
            if (aborted) {
              if (file.content_kind === "binary") {
                void file.stream.cancel().catch(() => {});
              }
              return;
            }
            const headers: Record<string, string> = {
              "content-type": file.mime_type,
              "content-length": String(file.bytes),
              etag: `"${file.sha256}"`,
              "x-folio-revision": String(file.revision),
              "x-folio-content-kind": file.content_kind,
              "x-folio-sha256": file.sha256,
              "cache-control": "no-store",
            };
            if (file.content_kind === "text") {
              res.writeHead(200, headers);
              res.end(file.bodyBuffer);
              return;
            }

            const reader = file.stream.getReader();
            activeReader = reader;
            try {
              // 1-chunk lookahead streaming: always hold back the last chunk until EOF verification
              // (byte length + SHA-256) completes. Single-chunk corruption returns HTTP 503 JSON before
              // headers are sent; multi-chunk corruption aborts short of Content-Length so clients fail.
              let pending: Uint8Array | null = null;
              let headersSent = false;
              while (!aborted) {
                const next = await reader.read();
                if (aborted) return;
                if (next.done) {
                  if (!headersSent) {
                    res.writeHead(200, headers);
                    headersSent = true;
                  }
                  if (pending && pending.byteLength > 0) {
                    const ok = await writeChunkWithBackpressure(res, pending, () => aborted);
                    if (!ok) return;
                  }
                  if (!aborted) {
                    res.end();
                  }
                  return;
                }
                const chunk = next.value;
                if (!chunk || chunk.byteLength === 0) continue;
                if (pending !== null) {
                  if (!headersSent) {
                    res.writeHead(200, headers);
                    headersSent = true;
                  }
                  const ok = await writeChunkWithBackpressure(res, pending, () => aborted);
                  if (!ok) return;
                }
                pending = chunk;
              }
            } catch (streamErr) {
              if (!res.headersSent) {
                throw streamErr;
              }
              res.destroy(streamErr instanceof Error ? streamErr : new Error(String(streamErr)));
            } finally {
              activeReader = null;
              reader.releaseLock();
            }
          } finally {
            res.off("close", onClose);
            req.off("aborted", onClose);
          }
          return;
        }

        if (req.method === "DELETE") {
          const queryRev = parseOptionalIntParam(url.searchParams.get("expected_revision"), "expected_revision");
          const ifMatchRev = parseIfMatchRevision(req.headers["if-match"]);
          if (queryRev !== undefined && ifMatchRev !== undefined && queryRev !== ifMatchRev) {
            throw new FolioError("INVALID_INPUT", "expected_revision query parameter disagrees with If-Match header");
          }
          const expectedRevision = queryRev ?? ifMatchRev;
          if (expectedRevision === undefined) {
            throw new FolioError("INVALID_INPUT", "expected_revision query parameter or If-Match header is required");
          }
          const receipt = await opts.service.deleteDoc(actor, {
            case_id: route.caseId,
            filename: route.filename,
            expected_revision: expectedRevision,
          });
          sendJson(res, 200, receipt);
          return;
        }

        sendJson(res, 405, { error: "METHOD_NOT_ALLOWED", message: "Use GET, PUT, or DELETE" }, { allow: "GET, PUT, DELETE" });
        return;
      }

      if (req.method === "GET" || req.method === "DELETE") {
        // Stateless Streamable HTTP server does not maintain long-lived SSE or server-side sessions
        res.writeHead(405, { "content-type": "application/json; charset=utf-8", allow: "POST" });
        res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed in stateless mode" }, id: null }));
        return;
      }

      if (req.method !== "POST") {
        sendJson(res, 405, { error: "METHOD_NOT_ALLOWED", message: "Use POST /mcp" });
        return;
      }

      const bodyRes = await readJsonBody(req);
      if (!bodyRes.ok) {
        sendJson(res, bodyRes.status, {
          jsonrpc: "2.0",
          error: { code: -32700, message: bodyRes.message },
          id: null,
        });
        return;
      }

      const mcpServer = createFolioMcpServer(opts.service, actor);
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });

      res.on("close", () => {
        void transport.close();
        void mcpServer.close();
      });

      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, bodyRes.value);
    } catch (err) {
      const closeHeader = req.method === "PUT" && !req.readableEnded ? { connection: "close" } : undefined;
      if (err instanceof PayloadTooLargeError) {
        if (!res.headersSent) {
          sendJson(res, 413, { code: "INVALID_INPUT", message: err.message }, closeHeader);
        }
        return;
      }
      if (err instanceof FolioError) {
        if (!res.headersSent) {
          const isPayloadTooLarge =
            req.method === "PUT" &&
            err.code === "INVALID_INPUT" &&
            /exceeds (?:limit|maximum size|.*maxBinaryBytes)/i.test(err.message);
          sendJson(res, isPayloadTooLarge ? 413 : folioErrorToHttpStatus(err.code), err.toPayload(), closeHeader);
        }
        return;
      }
      if (err instanceof VellumError) {
        const code: FolioErrorCode =
          err.code === "STORAGE_UNAVAILABLE" ||
          err.code === "NOT_FOUND" ||
          err.code === "FORBIDDEN" ||
          err.code === "REVISION_CONFLICT" ||
          err.code === "BINARY_FILE" ||
          err.code === "CONTENT_KIND_MISMATCH"
            ? err.code
            : "INVALID_INPUT";
        if (!res.headersSent) {
          sendJson(res, folioErrorToHttpStatus(code), new FolioError(code, err.message, err.details).toPayload(), closeHeader);
        }
        return;
      }
      if (!res.headersSent) {
        sendJson(res, 500, { error: "INTERNAL_ERROR", message: "Internal server error" }, closeHeader);
      }
      console.error("[folio-http] unhandled request error:", err);
    }
  });
}
