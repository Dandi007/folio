import {
  openVellum,
  S3BlobStore,
  type BlobStore,
  type S3BlobStoreConfig,
  type Vellum,
  type VellumDriverConfig,
} from "@dandi007/vellum";
import {
  finishLegacySqliteUpgrade,
  inspectLegacySqlite,
  stageLegacySqliteTablesIfNeeded,
} from "./migrate/legacy-sqlite.js";
import { DEFAULT_MAX_BINARY_BYTES, DEFAULT_MAX_FILE_BYTES, INDEX_FILENAME } from "./validation.js";

export const CASE_NAMESPACE = "case";
export const MEMORY_NAMESPACE = "memory";

function argVal(args: string[], flag: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === flag && i + 1 < args.length) {
      return args[i + 1];
    }
    if (a.startsWith(`${flag}=`)) {
      return a.slice(flag.length + 1);
    }
  }
  return undefined;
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

export function resolveFolioBlobConfig(args: string[] = []): S3BlobStoreConfig | undefined {
  const endpoint = argVal(args, "--s3-endpoint") ?? process.env["FOLIO_S3_ENDPOINT"];
  const bucket = argVal(args, "--s3-bucket") ?? process.env["FOLIO_S3_BUCKET"];
  const accessKeyId =
    argVal(args, "--s3-access-key") ?? process.env["FOLIO_S3_ACCESS_KEY"] ?? process.env["FOLIO_S3_ACCESS_KEY_ID"];
  const secretAccessKey =
    argVal(args, "--s3-secret-key") ?? process.env["FOLIO_S3_SECRET_KEY"] ?? process.env["FOLIO_S3_SECRET_ACCESS_KEY"];

  if (!endpoint && !bucket && !accessKeyId && !secretAccessKey) {
    return undefined;
  }
  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) {
    throw new Error(
      "Incomplete S3 configuration: FOLIO_S3_ENDPOINT, FOLIO_S3_BUCKET, FOLIO_S3_ACCESS_KEY, and FOLIO_S3_SECRET_KEY are all required when enabling S3 binary storage",
    );
  }
  const region = argVal(args, "--s3-region") ?? process.env["FOLIO_S3_REGION"] ?? "us-east-1";
  const rawPrefix = argVal(args, "--s3-prefix") ?? process.env["FOLIO_S3_PREFIX"] ?? "";
  let prefix = "";
  if (rawPrefix.length > 0) {
    prefix = rawPrefix.trim().replace(/^\/+|\/+$/g, "");
    if (prefix.length === 0) {
      throw new Error("Invalid S3 prefix: value must not normalize to an empty prefix (e.g. '/' or '///')");
    }
  }
  const rawPathStyle = (argVal(args, "--s3-force-path-style") ?? process.env["FOLIO_S3_FORCE_PATH_STYLE"] ?? "true")
    .trim()
    .toLowerCase();
  const forcePathStyle = rawPathStyle !== "false" && rawPathStyle !== "0";

  return {
    driver: "s3",
    endpoint,
    region,
    bucket,
    accessKeyId,
    secretAccessKey,
    ...(prefix ? { prefix } : {}),
    forcePathStyle,
  };
}

export async function openFolioVellum(
  storage: VellumDriverConfig,
  opts?: {
    maxBodyBytes?: number;
    maxBinaryBytes?: number;
    skipAutoUpgrade?: boolean;
    blobs?: S3BlobStoreConfig | BlobStore;
    ensureBucket?: boolean;
  },
): Promise<Vellum> {
  const runtimeMaxBodyBytes = opts?.maxBodyBytes ?? DEFAULT_MAX_FILE_BYTES;
  const runtimeMaxBinaryBytes = opts?.maxBinaryBytes ?? DEFAULT_MAX_BINARY_BYTES;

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

  let blobStore: BlobStore | undefined;
  if (opts?.blobs) {
    if ("put" in opts.blobs && typeof opts.blobs.put === "function") {
      blobStore = opts.blobs;
    } else {
      const s3 = new S3BlobStore(opts.blobs as S3BlobStoreConfig);
      const autoCreate = opts.ensureBucket ?? process.env["FOLIO_S3_AUTO_CREATE_BUCKET"] === "1";
      if (autoCreate) {
        let bucketReady = false;
        let inFlightEnsure: Promise<void> | null = null;
        const ensureOnce = async (): Promise<void> => {
          if (bucketReady) return;
          if (!inFlightEnsure) {
            inFlightEnsure = s3
              .ensureBucket()
              .then(() => {
                bucketReady = true;
              })
              .finally(() => {
                inFlightEnsure = null;
              });
          }
          return inFlightEnsure;
        };
        // Never block server / stdio startup on S3 network I/O; lazily ensure bucket on first binary PUT
        blobStore = {
          kind: s3.kind,
          async put(input) {
            await ensureOnce();
            return s3.put(input);
          },
          async get(key) {
            return s3.get(key);
          },
          async head(key) {
            return s3.head(key);
          },
          async delete(key) {
            return s3.delete(key);
          },
          listKeys: s3.listKeys ? (prefix?: string) => s3.listKeys(prefix) : undefined,
          close: () => s3.close(),
        };
      } else {
        blobStore = s3;
      }
    }
  }

  return openVellum({
    storage,
    ...(blobStore ? { blobs: blobStore } : {}),
    namespaces: {
      [CASE_NAMESPACE]: {
        uniqueTitle: false,
        defaultFilename: INDEX_FILENAME,
        maxBodyBytes: runtimeMaxBodyBytes,
        maxBinaryBytes: runtimeMaxBinaryBytes,
      },
      [MEMORY_NAMESPACE]: {
        uniqueTitle: false,
        defaultFilename: INDEX_FILENAME,
        maxBodyBytes: runtimeMaxBodyBytes,
        maxBinaryBytes: runtimeMaxBinaryBytes,
      },
    },
  });
}
