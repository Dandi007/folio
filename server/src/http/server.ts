import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { TokenAuth } from "../auth.js";
import { createFolioMcpServer } from "../mcp/server.js";
import type { FolioService } from "../service.js";
import type { ActorContext } from "../types.js";

const MAX_HTTP_BODY_BYTES = Number(process.env.FOLIO_MAX_HTTP_BODY_BYTES ?? 4 * 1024 * 1024);

function sendJson(res: ServerResponse, status: number, payload: Record<string, unknown>): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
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

export interface HttpServerOptions {
  service: FolioService;
  auth: TokenAuth;
  authMode: "token" | "local";
  defaultActor?: ActorContext;
}

export function createFolioHttpServer(opts: HttpServerOptions): HttpServer {
  const fallbackActor: ActorContext = opts.defaultActor ?? {
    tenant: "local",
    actor: "local",
    scope: "write",
  };

  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");

      if (url.pathname === "/healthz" && req.method === "GET") {
        sendJson(res, 200, { ok: true, status: "healthy" });
        return;
      }

      const isMemoryIndexJson = url.pathname === "/v1/memory/index";
      const isMemoryIndexMd = url.pathname === "/v1/memory/index.md";
      if (url.pathname !== "/mcp" && !isMemoryIndexJson && !isMemoryIndexMd) {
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
      if (!res.headersSent) {
        sendJson(res, 500, { error: "INTERNAL_ERROR", message: "Internal server error" });
      }
      console.error("[folio-http] unhandled request error:", err);
    }
  });
}
