import { createHash, randomBytes } from "node:crypto";
import type { FolioStore } from "./store/interface.js";
import { FolioError, type ActorContext, type TokenRecord, type TokenScope } from "./types.js";

const TOKEN_PREFIX = "fl_";

export function hashToken(rawToken: string): string {
  return createHash("sha256").update(rawToken, "utf8").digest("hex");
}

export function parseDurationMs(raw: string): number {
  const s = raw.trim();
  if (s === "0") return 0;
  const m = /^(\d+)(s|m|h|d)$/.exec(s);
  if (!m) {
    throw new FolioError("INVALID_INPUT", `Invalid duration '${raw}'; expected <n>s | <n>m | <n>h | <n>d or 0`);
  }
  const mult: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
  const val = Number(m[1]) * mult[m[2]];
  if (!Number.isFinite(val) || val <= 0) {
    throw new FolioError("INVALID_INPUT", `Duration must be positive: '${raw}'`);
  }
  return val;
}

export interface IssueTokenInput {
  tenant: string;
  actor: string;
  scope: TokenScope;
  ttl?: string;
  label?: string;
}

export class TokenAuth {
  constructor(private readonly store: FolioStore) {}

  issue(input: IssueTokenInput, now = new Date()): { token: string; record: TokenRecord } {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(input.tenant)) {
      throw new FolioError("INVALID_INPUT", "tenant must be lowercase kebab-case");
    }
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(input.actor)) {
      throw new FolioError("INVALID_INPUT", "actor must contain only alphanumeric or . _ : - characters");
    }
    if (input.scope !== "read" && input.scope !== "write") {
      throw new FolioError("INVALID_INPUT", "scope must be 'read' or 'write'");
    }

    const id = `tk${randomBytes(6).toString("hex")}`;
    const secret = randomBytes(24).toString("hex");
    const token = `${TOKEN_PREFIX}${id}_${secret}`;
    const tokenHash = hashToken(token);

    let expiresAt: string | null = null;
    if (input.ttl !== undefined && input.ttl.trim() !== "" && input.ttl.trim() !== "0") {
      const ms = parseDurationMs(input.ttl);
      expiresAt = new Date(now.getTime() + ms).toISOString();
    }

    const record: TokenRecord = {
      id,
      token_hash: tokenHash,
      tenant: input.tenant,
      actor: input.actor,
      scope: input.scope,
      label: input.label ?? "",
      created_at: now.toISOString(),
      expires_at: expiresAt,
      revoked_at: null,
    };

    this.store.insertToken(record);
    return { token, record };
  }

  revoke(id: string, now = new Date()): boolean {
    return this.store.revokeToken(id, now.toISOString());
  }

  list(tenant?: string): Array<Omit<TokenRecord, "token_hash">> {
    return this.store.listTokens(tenant).map(({ token_hash: _ignored, ...rest }) => rest);
  }

  authenticateBearer(authHeader: string | undefined | null, now = new Date()): ActorContext | null {
    if (!authHeader) return null;
    const m = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
    if (!m) return null;
    const rawToken = m[1];
    const hash = hashToken(rawToken);
    const rec = this.store.findTokenByHash(hash);
    if (!rec) return null;
    if (rec.revoked_at !== null) return null;
    if (rec.expires_at !== null && new Date(rec.expires_at).getTime() <= now.getTime()) {
      return null;
    }
    return {
      tenant: rec.tenant,
      actor: rec.actor,
      scope: rec.scope,
    };
  }
}
