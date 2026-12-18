#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { TokenAuth } from "./auth.js";
import { createFolioHttpServer } from "./http/server.js";
import { createFolioMcpServer } from "./mcp/server.js";
import { FolioService } from "./service.js";
import { openFolioVellum, resolveFolioBlobConfig, resolveFolioStorageConfig } from "./storage.js";

function getArgValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx !== -1 && idx + 1 < args.length) {
    return args[idx + 1];
  }
  return undefined;
}

async function main() {
  const args = process.argv.slice(2);
  const isStdio = args.includes("--stdio");
  const storage = resolveFolioStorageConfig(args);
  const blobs = resolveFolioBlobConfig(args);

  const vellum = await openFolioVellum(storage, { ...(blobs ? { blobs } : {}) });
  const service = new FolioService(vellum);

  if (isStdio) {
    const actor = {
      tenant: getArgValue(args, "--tenant") ?? process.env.FOLIO_TENANT ?? "local",
      actor: getArgValue(args, "--actor") ?? process.env.FOLIO_ACTOR ?? "local",
      scope: "write" as const,
    };
    const mcpServer = createFolioMcpServer(service, actor);
    const transport = new StdioServerTransport();
    await mcpServer.connect(transport);

    const shutdown = () => {
      void mcpServer.close().finally(() => void vellum.close().finally(() => process.exit(0)));
    };
    process.on("SIGTERM", shutdown);
    process.on("SIGINT", shutdown);
    return;
  }

  const port = Number(getArgValue(args, "--port") ?? process.env.FOLIO_PORT ?? 8080);
  const authMode = (process.env.FOLIO_AUTH_MODE ?? "token").toLowerCase() === "local" ? "local" : "token";
  const defaultHost = authMode === "local" ? "127.0.0.1" : "0.0.0.0";
  const host = getArgValue(args, "--host") ?? process.env.FOLIO_HOST ?? defaultHost;

  const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "::1";
  if (authMode === "local" && !isLoopback && process.env.FOLIO_ALLOW_INSECURE_LOCAL_BIND !== "1") {
    throw new Error(
      `Refusing to bind unauthenticated local mode to non-loopback host '${host}'. ` +
        `Use loopback (127.0.0.1), switch to FOLIO_AUTH_MODE=token, or explicitly set FOLIO_ALLOW_INSECURE_LOCAL_BIND=1.`,
    );
  }
  const auth = new TokenAuth(vellum);

  const server = createFolioHttpServer({ service, auth, authMode });

  server.listen(port, host, () => {
    console.log(
      `[folio-server] listening on http://${host}:${port} (driver=${vellum.driver}, auth=${authMode}, blobs=${blobs ? "s3" : "none"})`,
    );
  });

  const shutdown = () => {
    server.close(() => {
      void vellum.close().finally(() => process.exit(0));
    });
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

main().catch((err) => {
  console.error("[folio-server] fatal startup error:", err);
  process.exit(1);
});
