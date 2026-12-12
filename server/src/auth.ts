import { createHash } from "node:crypto";
import { VellumError, type TokenSummary, type Vellum } from "@dandi007/vellum";
import { FolioError, type ActorContext, type TokenScope } from "./types.js";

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

export interface FolioTokenSummary {
  id: string;
  tenant: string;
  actor: string;
  scope: TokenScope;
  label: string;
  created_at: string;
  expires_at: string | null;
  revoked_at: string | null;
}

function toSummary(t: TokenSummary): FolioTokenSummary {
  return {
    id: t.id,
    tenant: t.tenant,
    actor: t.actor,
    scope: t.scope,
    label: t.label,
    created_at: t.createdAt,
    expires_at: t.expiresAt,
    revoked_at: t.revokedAt,
  };
}

export class TokenAuth {
  constructor(private readonly vellum: Vellum) {}

  async issue(input: IssueTokenInput): Promise<{ token: string; record: FolioTokenSummary }> {
    let ttlMs: number | undefined;
    if (input.ttl !== undefined && input.ttl.trim() !== "" && input.ttl.trim() !== "0") {
      ttlMs = parseDurationMs(input.ttl);
    }
    try {
      const issued = await this.vellum.tokens.issue({
        tenant: input.tenant,
        actor: input.actor,
        scope: input.scope,
        label: input.label ?? "",
        ...(ttlMs !== undefined ? { ttlMs } : {}),
      });
      return { token: issued.token, record: toSummary(issued.record) };
    } catch (err) {
      if (err instanceof VellumError) {
        throw new FolioError("INVALID_INPUT", err.message);
      }
      throw err;
    }
  }

  async revoke(id: string): Promise<boolean> {
    const res = await this.vellum.tokens.revoke(id);
    return res.revoked;
  }

  async list(tenant?: string): Promise<FolioTokenSummary[]> {
    const list = await this.vellum.tokens.list(tenant ? { tenant } : undefined);
    return list.map(toSummary);
  }

  async authenticateBearer(authHeader: string | undefined | null): Promise<ActorContext | null> {
    if (!authHeader) return null;
    const m = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
    if (!m) return null;
    try {
      const resolved = await this.vellum.tokens.resolve(m[1]);
      return {
        tenant: resolved.tenant,
        actor: resolved.actor,
        scope: resolved.scope,
        ...(resolved.namespaces ? { namespaces: resolved.namespaces } : {}),
      };
    } catch (err) {
      if (err instanceof VellumError && (err.code === "UNAUTHORIZED" || err.code === "TOKEN_EXPIRED")) {
        return null;
      }
      throw err;
    }
  }
}
