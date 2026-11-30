/**
 * Durable ops pending actions (serverless-safe).
 * Lifecycle: open → claim(processing+lease) → complete | release.
 * Stable operationKey is reused as RPC dedupe_key across retries.
 * Storage: existing Upstash/Vercel KV Redis REST — no process-local Map.
 * Fail-closed when Redis is unavailable.
 */

import { createHash, randomBytes } from "crypto";
import {
  redisCommand,
  redisCreds,
  redisRequired,
} from "@/lib/redis-rest";

export type OpsPendingKind =
  | "reschedule_input"
  | "quote_input"
  | "assign_input"
  | "ai"
  | "confirm_cancel"
  | "confirm_reschedule"
  | "confirm_assign"
  | "confirm_quote"
  | "confirm_status";

export type OpsPendingLifecycleStatus = "open" | "processing" | "completed";

export type OpsPendingRecord = {
  token: string;
  /** Stable idempotency key for DB mutations (survives retries). */
  operationKey: string;
  kind: OpsPendingKind;
  chatId: string;
  adminChatId: string;
  orderId?: string;
  /** Snapshot used to reject stale confirmations. */
  expectedStatus?: string;
  expectedServiceDate?: string | null;
  expectedPreferredTime?: string | null;
  expectedAssignedStaffId?: string | null;
  expectedQuoteEuro?: number | null;
  proposedServiceDate?: string;
  proposedPreferredTime?: string;
  proposedStaffId?: string;
  proposedQuoteEuro?: number;
  proposedStatus?: string;
  lifecycle: OpsPendingLifecycleStatus;
  leaseExpiresAt?: string;
  env: string;
  createdAt: string;
  expiresAt: string;
};

export type OpsPendingDeps = {
  redisCreds: typeof redisCreds;
  redisRequired: typeof redisRequired;
  redisCommand: typeof redisCommand;
  now?: () => Date;
};

const defaultDeps: OpsPendingDeps = {
  redisCreds,
  redisRequired,
  redisCommand,
  now: () => new Date(),
};

/** 10 minutes — critical confirmations and input collection. */
export const OPS_PENDING_TTL_SEC = 600;
/** Processing lease — reclaim after this if worker dies mid-flight. */
export const OPS_PENDING_LEASE_SEC = 90;
/** Keep completion marker for ambiguous-response reconciliation. */
export const OPS_PENDING_DONE_TTL_SEC = 86_400;

const CLAIM_LUA = `
local tokKey = KEYS[1]
local leaseKey = KEYS[2]
local raw = redis.call("GET", tokKey)
if not raw then
  return nil
end
local lease = redis.call("GET", leaseKey)
local nowMs = tonumber(ARGV[1])
local leaseMs = tonumber(ARGV[2])
local ttlSec = tonumber(ARGV[3])
if lease then
  return "busy"
end
local ok = redis.call("SET", leaseKey, "1", "PX", leaseMs, "NX")
if not ok then
  return "busy"
end
redis.call("SET", tokKey, raw, "KEEPTTL")
return raw
`;

function opsEnvLabel(): string {
  if (process.env.VERCEL_ENV?.trim()) return process.env.VERCEL_ENV.trim();
  if (process.env.VERCEL === "1") return "vercel";
  return "local";
}

function chatKey(chatId: number | string, env = opsEnvLabel()): string {
  return `ops:pending:chat:${env}:${String(chatId)}`;
}

function tokenKey(token: string, env = opsEnvLabel()): string {
  return `ops:pending:tok:${env}:${token}`;
}

function leaseKey(token: string, env = opsEnvLabel()): string {
  return `ops:pending:lease:${env}:${token}`;
}

function doneKey(operationKey: string, env = opsEnvLabel()): string {
  return `ops:pending:done:${env}:${operationKey}`;
}

export function createOpsPendingToken(): string {
  return randomBytes(8).toString("hex");
}

export function createOpsOperationKey(token: string): string {
  return `op:${token}`;
}

export function fingerprintOrderState(input: {
  status: string;
  serviceDate?: string | null;
  preferredTime?: string | null;
  assignedStaffId?: string | null;
  quoteEuro?: number | null;
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        s: input.status,
        d: input.serviceDate ?? null,
        t: input.preferredTime ?? null,
        a: input.assignedStaffId ?? null,
        q: input.quoteEuro ?? null,
      }),
    )
    .digest("hex")
    .slice(0, 16);
}

function assertRedis(deps: OpsPendingDeps): void {
  if (!deps.redisCreds()) {
    throw new Error("Ops pending недоступен: нет Redis");
  }
}

function parseRecord(raw: string): OpsPendingRecord | null {
  try {
    const parsed = JSON.parse(raw) as OpsPendingRecord;
    if (!parsed.operationKey && parsed.token) {
      parsed.operationKey = createOpsOperationKey(parsed.token);
    }
    if (!parsed.lifecycle) parsed.lifecycle = "open";
    return parsed;
  } catch {
    return null;
  }
}

export async function setOpsPending(
  chatId: number | string,
  record: Omit<
    OpsPendingRecord,
    "env" | "createdAt" | "expiresAt" | "chatId" | "lifecycle" | "operationKey"
  > & {
    chatId?: string;
    operationKey?: string;
    lifecycle?: OpsPendingLifecycleStatus;
  },
  deps: OpsPendingDeps = defaultDeps,
): Promise<OpsPendingRecord> {
  assertRedis(deps);
  const now = (deps.now ?? (() => new Date()))();
  const env = opsEnvLabel();
  const token = record.token;
  const full: OpsPendingRecord = {
    ...record,
    token,
    operationKey: record.operationKey ?? createOpsOperationKey(token),
    chatId: String(chatId),
    adminChatId: String(record.adminChatId),
    lifecycle: record.lifecycle ?? "open",
    env,
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + OPS_PENDING_TTL_SEC * 1000).toISOString(),
  };
  const payload = JSON.stringify(full);
  await deps.redisCommand(["SET", chatKey(chatId, env), payload, "EX", OPS_PENDING_TTL_SEC]);
  await deps.redisCommand(["SET", tokenKey(full.token, env), payload, "EX", OPS_PENDING_TTL_SEC]);
  await deps.redisCommand(["DEL", leaseKey(full.token, env)]).catch(() => undefined);
  return full;
}

export async function getOpsPending(
  chatId: number | string,
  deps: OpsPendingDeps = defaultDeps,
): Promise<OpsPendingRecord | null> {
  assertRedis(deps);
  const raw = await deps.redisCommand(["GET", chatKey(chatId)]);
  if (typeof raw !== "string" || !raw) return null;
  const parsed = parseRecord(raw);
  if (!parsed) return null;
  const nowMs = (deps.now ?? (() => new Date()))().getTime();
  if (parsed.expiresAt && Date.parse(parsed.expiresAt) <= nowMs) {
    await clearOpsPending(chatId, deps);
    return null;
  }
  return parsed;
}

export async function getOpsPendingByToken(
  token: string,
  deps: OpsPendingDeps = defaultDeps,
): Promise<OpsPendingRecord | null> {
  assertRedis(deps);
  if (!/^[a-f0-9]{16}$/.test(token)) return null;
  const raw = await deps.redisCommand(["GET", tokenKey(token)]);
  if (typeof raw !== "string" || !raw) return null;
  const parsed = parseRecord(raw);
  if (!parsed) return null;
  const nowMs = (deps.now ?? (() => new Date()))().getTime();
  if (parsed.expiresAt && Date.parse(parsed.expiresAt) <= nowMs) {
    await clearOpsPending(parsed.chatId, deps).catch(() => undefined);
    await deps.redisCommand(["DEL", tokenKey(token)]).catch(() => undefined);
    return null;
  }
  return parsed;
}

export type OpsPendingClaimResult =
  | { ok: true; pending: OpsPendingRecord; reconciled?: false }
  | { ok: true; pending: OpsPendingRecord; reconciled: true; resultJson: string }
  | { ok: false; reason: "missing" | "busy" | "completed_empty" };

/**
 * Atomic claim for execution. Reconciles if completion marker already exists
 * (DB succeeded but prior response was lost).
 */
export async function claimOpsPending(
  chatId: number | string,
  expected: OpsPendingRecord,
  deps: OpsPendingDeps = defaultDeps,
): Promise<OpsPendingClaimResult> {
  assertRedis(deps);
  const env = expected.env || opsEnvLabel();
  const now = (deps.now ?? (() => new Date()))();

  const doneRaw = await deps.redisCommand([
    "GET",
    doneKey(expected.operationKey, env),
  ]);
  if (typeof doneRaw === "string" && doneRaw) {
    return {
      ok: true,
      pending: { ...expected, lifecycle: "completed" },
      reconciled: true,
      resultJson: doneRaw,
    };
  }

  const claim = await deps.redisCommand([
    "EVAL",
    CLAIM_LUA,
    2,
    tokenKey(expected.token, env),
    leaseKey(expected.token, env),
    String(now.getTime()),
    String(OPS_PENDING_LEASE_SEC * 1000),
    String(OPS_PENDING_TTL_SEC),
  ]);

  if (claim === "busy") return { ok: false, reason: "busy" };
  if (claim == null) return { ok: false, reason: "missing" };
  if (typeof claim !== "string") return { ok: false, reason: "missing" };

  const pending = parseRecord(claim);
  if (!pending) return { ok: false, reason: "missing" };
  if (pending.chatId !== String(chatId)) return { ok: false, reason: "missing" };
  if (pending.token !== expected.token) return { ok: false, reason: "busy" };

  const processing: OpsPendingRecord = {
    ...pending,
    lifecycle: "processing",
    leaseExpiresAt: new Date(
      now.getTime() + OPS_PENDING_LEASE_SEC * 1000,
    ).toISOString(),
  };
  const payload = JSON.stringify(processing);
  await deps.redisCommand([
    "SET",
    tokenKey(processing.token, env),
    payload,
    "KEEPTTL",
  ]);
  await deps.redisCommand([
    "SET",
    chatKey(chatId, env),
    payload,
    "KEEPTTL",
  ]);

  return { ok: true, pending: processing };
}

/** Mark successful completion; retains done marker for ambiguous retries. */
export async function completeOpsPending(
  pending: OpsPendingRecord,
  resultJson: string,
  deps: OpsPendingDeps = defaultDeps,
): Promise<void> {
  assertRedis(deps);
  const env = pending.env || opsEnvLabel();
  await deps.redisCommand([
    "SET",
    doneKey(pending.operationKey, env),
    resultJson,
    "EX",
    OPS_PENDING_DONE_TTL_SEC,
  ]);
  await deps.redisCommand(["DEL", leaseKey(pending.token, env)]).catch(() => undefined);
  await deps.redisCommand(["DEL", tokenKey(pending.token, env)]).catch(() => undefined);
  await deps.redisCommand(["DEL", chatKey(pending.chatId, env)]).catch(() => undefined);
}

/**
 * Release lease after a definite failure so the admin can retry the same token
 * (same operationKey) without creating a new mutation identity.
 */
export async function releaseOpsPending(
  pending: OpsPendingRecord,
  deps: OpsPendingDeps = defaultDeps,
): Promise<void> {
  assertRedis(deps);
  const env = pending.env || opsEnvLabel();
  const open: OpsPendingRecord = {
    ...pending,
    lifecycle: "open",
    leaseExpiresAt: undefined,
  };
  const payload = JSON.stringify(open);
  const ttlLeft = Math.max(
    30,
    Math.floor((Date.parse(pending.expiresAt) - (deps.now ?? (() => new Date()))().getTime()) / 1000),
  );
  await deps.redisCommand(["DEL", leaseKey(pending.token, env)]).catch(() => undefined);
  await deps.redisCommand(["SET", tokenKey(pending.token, env), payload, "EX", ttlLeft]);
  await deps.redisCommand(["SET", chatKey(pending.chatId, env), payload, "EX", ttlLeft]);
}

/**
 * Legacy atomic consume (tests / cancel path). Prefer claim/complete for mutations.
 * Deletes only if stored JSON still matches exactly.
 */
const CONSUME_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
else
  return 0
end
`;

export async function consumeOpsPending(
  chatId: number | string,
  expected: OpsPendingRecord,
  deps: OpsPendingDeps = defaultDeps,
): Promise<boolean> {
  assertRedis(deps);
  const env = expected.env || opsEnvLabel();
  const payload = JSON.stringify(expected);
  const result = await deps.redisCommand([
    "EVAL",
    CONSUME_LUA,
    1,
    chatKey(chatId, env),
    payload,
  ]);
  const ok = result === 1 || result === true;
  if (ok) {
    await deps.redisCommand(["DEL", tokenKey(expected.token, env)]).catch(() => undefined);
    await deps.redisCommand(["DEL", leaseKey(expected.token, env)]).catch(() => undefined);
  }
  return ok;
}

export async function clearOpsPending(
  chatId: number | string,
  deps: OpsPendingDeps = defaultDeps,
): Promise<void> {
  assertRedis(deps);
  let token: string | undefined;
  try {
    const raw = await deps.redisCommand(["GET", chatKey(chatId)]);
    if (typeof raw === "string" && raw) {
      token = (JSON.parse(raw) as OpsPendingRecord).token;
    }
  } catch {
    // ignore parse errors
  }
  await deps.redisCommand(["DEL", chatKey(chatId)]);
  if (token) {
    await deps.redisCommand(["DEL", tokenKey(token)]).catch(() => undefined);
    await deps.redisCommand(["DEL", leaseKey(token)]).catch(() => undefined);
  }
}

export function isOpsPendingStorageAvailable(
  deps: OpsPendingDeps = defaultDeps,
): boolean {
  return Boolean(deps.redisCreds());
}

export function opsPendingUnavailableMessage(): string {
  if (redisRequired() || process.env.VERCEL === "1") {
    return "Временное действие недоступно: Redis обязателен на Vercel.";
  }
  return "Временное действие недоступно: настройте Upstash/KV Redis.";
}

/** Classify errors for pending recovery UX. */
export function classifyOpsMutationError(error: unknown): "definite" | "ambiguous" {
  const message = error instanceof Error ? error.message : String(error ?? "");
  if (
    /stale|недопустимый|нельзя изменять|не найден|конфликт|duration unknown|schedule|прав|истек/i.test(
      message,
    )
  ) {
    return "definite";
  }
  if (/network|timeout|fetch failed|502|503|ECONN|Redis request failed|Пустой ответ/i.test(message)) {
    return "ambiguous";
  }
  // Unknown provider/DB errors: treat as ambiguous to avoid duplicate mutations.
  return "ambiguous";
}
