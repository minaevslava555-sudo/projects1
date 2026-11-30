/**
 * Ops AI usage protection — Redis rate limits + conservative defaults.
 * No invented monetary budgets. Fail-closed when Redis required/unavailable on Vercel.
 *
 * Proposed limits (owner approval required before raising in production):
 * - perAdminPerHour: 30
 * - globalPerHour: 120
 * - perAdminPerDay: 100
 * - globalPerDay: 400
 * - maxInputChars: 2000 / maxOutputTokens: 800 / history: 8 / timeout: 25s
 */

import { createHash } from "crypto";
import { consumeRateLimit } from "@/lib/rate-limit";
import { redisCommand, redisCreds, redisRequired } from "@/lib/redis-rest";

export type OpsAiLimits = {
  /** Max Ops AI requests per administrator per hour. */
  perAdminPerHour: number;
  /** Max Ops AI requests globally per hour. */
  globalPerHour: number;
  /** Max Ops AI requests per administrator per calendar day (UTC window). */
  perAdminPerDay: number;
  /** Max Ops AI requests globally per calendar day (UTC window). */
  globalPerDay: number;
  /** Max characters of user input accepted. */
  maxInputChars: number;
  /** Approximate max completion tokens sent to the provider. */
  maxOutputTokens: number;
  /** Max prior turns kept in ops AI history. */
  maxHistoryMessages: number;
  /** Provider HTTP timeout ms. */
  timeoutMs: number;
  /** Duplicate request suppression window seconds. */
  dedupeTtlSec: number;
};

/** Conservative server-side defaults (validated; overridable via ops settings payload.aiLimits). */
export const DEFAULT_OPS_AI_LIMITS: OpsAiLimits = {
  perAdminPerHour: 30,
  globalPerHour: 120,
  perAdminPerDay: 100,
  globalPerDay: 400,
  maxInputChars: 2000,
  maxOutputTokens: 800,
  maxHistoryMessages: 8,
  timeoutMs: 25_000,
  dedupeTtlSec: 15,
};

/** Human-readable proposal for owner approval before activation. */
export const OPS_AI_LIMITS_PROPOSAL = {
  ...DEFAULT_OPS_AI_LIMITS,
  note:
    "No monetary budget modeled. Raise only after owner approval. Redis fail-closed.",
};

export function validateOpsAiLimits(
  raw: unknown,
): { ok: true; limits: OpsAiLimits } | { ok: false; error: string } {
  if (raw == null) return { ok: true, limits: { ...DEFAULT_OPS_AI_LIMITS } };
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "aiLimits must be an object" };
  }
  const data = raw as Record<string, unknown>;
  const next = { ...DEFAULT_OPS_AI_LIMITS };
  const intKeys: (keyof OpsAiLimits)[] = [
    "perAdminPerHour",
    "globalPerHour",
    "perAdminPerDay",
    "globalPerDay",
    "maxInputChars",
    "maxOutputTokens",
    "maxHistoryMessages",
    "timeoutMs",
    "dedupeTtlSec",
  ];
  for (const key of intKeys) {
    if (data[key] === undefined) continue;
    const n = Number(data[key]);
    if (!Number.isFinite(n) || n <= 0 || !Number.isInteger(n)) {
      return { ok: false, error: `aiLimits.${key} must be a positive integer` };
    }
    next[key] = n;
  }
  if (next.maxInputChars > 8000) return { ok: false, error: "maxInputChars too large" };
  if (next.maxOutputTokens > 4000) return { ok: false, error: "maxOutputTokens too large" };
  if (next.timeoutMs > 55_000) return { ok: false, error: "timeoutMs too large" };
  if (next.perAdminPerHour > 500) return { ok: false, error: "perAdminPerHour too large" };
  if (next.globalPerHour > 2000) return { ok: false, error: "globalPerHour too large" };
  if (next.perAdminPerDay > 5000) return { ok: false, error: "perAdminPerDay too large" };
  if (next.globalPerDay > 20_000) return { ok: false, error: "globalPerDay too large" };
  if (next.perAdminPerDay < next.perAdminPerHour) {
    return { ok: false, error: "perAdminPerDay must be >= perAdminPerHour" };
  }
  if (next.globalPerDay < next.globalPerHour) {
    return { ok: false, error: "globalPerDay must be >= globalPerHour" };
  }
  return { ok: true, limits: next };
}

export function assertOpsAiSafetyInfra(): void {
  if (!redisCreds()) {
    if (redisRequired() || process.env.VERCEL === "1") {
      throw new Error("Ops AI недоступен: Redis обязателен");
    }
    throw new Error("Ops AI недоступен: настройте Redis для лимитов");
  }
}

export async function consumeOpsAiRateLimits(
  adminUserId: string,
  limits: OpsAiLimits,
): Promise<void> {
  assertOpsAiSafetyInfra();
  const adminHour = await consumeRateLimit(
    `ops-ai:admin:${adminUserId}`,
    limits.perAdminPerHour,
    3600,
  );
  if (!adminHour.ok) {
    throw new Error(
      `Лимит Ops AI для администратора. Повторите через ~${adminHour.retryAfterSec}с`,
    );
  }
  const globalHour = await consumeRateLimit(
    "ops-ai:global",
    limits.globalPerHour,
    3600,
  );
  if (!globalHour.ok) {
    throw new Error(
      `Глобальный лимит Ops AI. Повторите через ~${globalHour.retryAfterSec}с`,
    );
  }
  const adminDay = await consumeRateLimit(
    `ops-ai:admin-day:${adminUserId}`,
    limits.perAdminPerDay,
    86_400,
  );
  if (!adminDay.ok) {
    throw new Error(
      `Дневной лимит Ops AI для администратора. Повторите через ~${adminDay.retryAfterSec}с`,
    );
  }
  const globalDay = await consumeRateLimit(
    "ops-ai:global-day",
    limits.globalPerDay,
    86_400,
  );
  if (!globalDay.ok) {
    throw new Error(
      `Глобальный дневной лимит Ops AI. Повторите через ~${globalDay.retryAfterSec}с`,
    );
  }
}

/** Returns false when this fingerprint was already claimed (duplicate). */
export async function claimOpsAiRequestDedupe(
  adminUserId: string,
  userText: string,
  ttlSec: number,
): Promise<boolean> {
  assertOpsAiSafetyInfra();
  const hash = createHash("sha256")
    .update(`${adminUserId}\n${userText.trim()}`)
    .digest("hex")
    .slice(0, 24);
  const key = `ops-ai:dedupe:${hash}`;
  const result = await redisCommand(["SET", key, "1", "EX", ttlSec, "NX"]);
  return result === "OK" || result === true;
}
