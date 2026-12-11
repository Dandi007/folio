import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type TransportMode = "http" | "stdio";

export function getTransportMode(): TransportMode {
  const raw = (process.env.FOLIO_TRANSPORT ?? "http").toLowerCase();
  if (raw !== "http" && raw !== "stdio") {
    throw new Error(`Invalid FOLIO_TRANSPORT=${raw}; expected 'http' or 'stdio'`);
  }
  return raw;
}

export function getEnv() {
  return {
    transport: getTransportMode(),
    baseUrl: process.env.FOLIO_BASE_URL ?? "http://folio-server:8080",
    mcpUrl: process.env.FOLIO_MCP_URL ?? "http://folio-server:8080/mcp",
    stdioBin: process.env.FOLIO_STDIO_BIN ?? "/opt/folio-bin/dist/index.js",
    tokenAWrite: process.env.FOLIO_TOKEN_A_WRITE ?? "",
    tokenARead: process.env.FOLIO_TOKEN_A_READ ?? "",
    tokenAActor2: process.env.FOLIO_TOKEN_A_ACTOR2 ?? "",
    tokenBWrite: process.env.FOLIO_TOKEN_B_WRITE ?? "",
    tokenExpired: process.env.FOLIO_TOKEN_EXPIRED ?? "",
    tokenRevoked: process.env.FOLIO_TOKEN_REVOKED ?? "",
    restartPhase: process.env.FOLIO_RESTART_PHASE ?? "",
    stateDir: process.env.FOLIO_STATE_DIR ?? "/state",
    migrationReport: process.env.FOLIO_MIGRATION_REPORT ?? "/state/migration-report.json",
    migrationFixture: process.env.FOLIO_MIGRATION_FIXTURE ?? "/e2e/fixtures/docstore-export.sample.json",
  };
}

export function makeTempDbPath(prefix = "folio-stdio-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return join(dir, "folio.db");
}

export function uniq(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}
