/**
 * Folio reference server entrypoint (scaffold stub for E2E harness PR).
 * Implementation will be added in subsequent PRs to make `make e2e` pass.
 */
import { createServer } from "node:http";

const args = process.argv.slice(2);
const isStdio = args.includes("--stdio");

if (isStdio) {
  // Stub stdio mode: respond with JSON-RPC method-not-implemented until server is implemented.
  process.stdin.setEncoding("utf8");
  let buffer = "";
  process.stdin.on("data", (chunk: string) => {
    buffer += chunk;
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const msg = JSON.parse(line) as { id?: string | number | null };
        if (msg.id !== undefined) {
          process.stdout.write(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              error: { code: -32601, message: "Folio server not implemented yet (E2E red baseline)" },
            }) + "\n",
          );
        }
      } catch {
        process.stdout.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: null,
            error: { code: -32700, message: "Parse error" },
          }) + "\n",
        );
      }
    }
  });
} else {
  const port = Number(process.env.FOLIO_PORT ?? 8080);
  const host = process.env.FOLIO_HOST ?? "0.0.0.0";

  const server = createServer((req, res) => {
    if (req.url === "/healthz" && req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, status: "stub" }));
      return;
    }
    res.writeHead(501, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "NOT_IMPLEMENTED", message: "Folio server not implemented yet (E2E red baseline)" }));
  });

  server.listen(port, host, () => {
    console.log(`[folio-server stub] listening on http://${host}:${port}`);
  });

  const shutdown = () => {
    server.close(() => process.exit(0));
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}
