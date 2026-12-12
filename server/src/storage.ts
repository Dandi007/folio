import { openVellum, type Vellum, type VellumDriverConfig } from "@dandi007/vellum";
import {
  finishLegacySqliteUpgrade,
  inspectLegacySqlite,
  stageLegacySqliteTablesIfNeeded,
} from "./migrate/legacy-sqlite.js";
import { DEFAULT_MAX_FILE_BYTES, INDEX_FILENAME } from "./validation.js";

export const CASE_NAMESPACE = "case";
export const MEMORY_NAMESPACE = "memory";

function argVal(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  return idx !== -1 && idx + 1 < args.length ? args[idx + 1] : undefined;
}

export function resolveFolioStorageConfig(args: string[] = []): VellumDriverConfig {
  const storageKind = (argVal(args, "--storage") ?? process.env["FOLIO_STORAGE"] ?? "sqlite").toLowerCase();
  if (storageKind === "postgres" || storageKind === "postgresql" || storageKind === "pg") {
    const connectionString = argVal(args, "--pg-url") ?? process.env["FOLIO_PG_URL"] ?? process.env["DATABASE_URL"];
    if (!connectionString) {
      throw new Error("FOLIO_PG_URL (or DATABASE_URL / --pg-url) is required when FOLIO_STORAGE=postgres");
    }
    const schema = argVal(args, "--pg-schema") ?? process.env["FOLIO_PG_SCHEMA"] ?? "public";
    return { driver: "postgres", connectionString, schema };
  }
  const path = argVal(args, "--db") ?? process.env["FOLIO_DB"] ?? "/data/folio.db";
  return { driver: "sqlite", path };
}

export async function openFolioVellum(
  storage: VellumDriverConfig,
  opts?: { maxBodyBytes?: number; skipAutoUpgrade?: boolean },
): Promise<Vellum> {
  const runtimeMaxBodyBytes = opts?.maxBodyBytes ?? DEFAULT_MAX_FILE_BYTES;

  if (storage.driver === "sqlite" && !opts?.skipAutoUpgrade) {
    const preflight = inspectLegacySqlite(storage.path);
    if (preflight.hasLegacySchema) {
      const upgradeMaxBytes = Math.max(runtimeMaxBodyBytes, 16 * 1024 * 1024, preflight.maxBodyBytes + 1024);
      const needsUpgrade = stageLegacySqliteTablesIfNeeded(storage.path);
      if (needsUpgrade) {
        const upgradeVellum = await openVellum({
          storage,
          namespaces: {
            [CASE_NAMESPACE]: {
              uniqueTitle: false,
              defaultFilename: INDEX_FILENAME,
              maxBodyBytes: upgradeMaxBytes,
            },
            [MEMORY_NAMESPACE]: {
              uniqueTitle: false,
              defaultFilename: INDEX_FILENAME,
              maxBodyBytes: upgradeMaxBytes,
            },
          },
        });
        try {
          await finishLegacySqliteUpgrade(storage.path, upgradeVellum);
        } finally {
          await upgradeVellum.close();
        }
      }
    }
  }

  return openVellum({
    storage,
    namespaces: {
      [CASE_NAMESPACE]: {
        uniqueTitle: false,
        defaultFilename: INDEX_FILENAME,
        maxBodyBytes: runtimeMaxBodyBytes,
      },
      [MEMORY_NAMESPACE]: {
        uniqueTitle: false,
        defaultFilename: INDEX_FILENAME,
        maxBodyBytes: runtimeMaxBodyBytes,
      },
    },
  });
}
