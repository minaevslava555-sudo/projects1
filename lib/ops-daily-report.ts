/**
 * Daily Ops report scheduling + delivery lifecycle (Europe/Lisbon).
 *
 * Vercel Cron is UTC-only and cannot express DST-aware 07:00 Lisbon with one
 * expression. We schedule 06:00/06:30/07:00/07:30 UTC and accept:
 * - primary: Lisbon local hour === 07
 * - recovery: Lisbon local hour === 08 when prior attempt failed/ambiguous
 *
 * Delivery lifecycle (Redis): processing → delivered | failed | ambiguous.
 * We do NOT claim exactly-once Telegram delivery (external API cannot guarantee it).
 *
 * LIMITATION: automatic activation remains blocked pending owner approval.
 * Winter (WET): only 07:00 UTC maps to local 07; 07:30 provides same-hour retry.
 * Summer (WEST): 06:00/06:30 → local 07; 07:00/07:30 → local 08 recovery window.
 */

import { dateInTimezone } from "@/lib/ops-settings";
import { redisCommand, redisCreds } from "@/lib/redis-rest";
import { shouldHandleTelegramUpdates } from "@/lib/telegram-runtime";

export const OPS_REPORT_TIMEZONE = "Europe/Lisbon";
export const OPS_REPORT_LOCAL_HOUR = 7;
export const OPS_REPORT_RECOVERY_HOUR = 8;
export const OPS_REPORT_LEASE_SEC = 120;
export const OPS_REPORT_STATE_TTL_SEC = 48 * 3600;

export type DailyReportDeliveryState =
  | "processing"
  | "delivered"
  | "failed"
  | "ambiguous";

export type DailyReportStateRecord = {
  state: DailyReportDeliveryState;
  updatedAt: string;
  leaseExpiresAt?: string;
  deliveredCount?: number;
  failedCount?: number;
  error?: string;
  env: string;
  day: string;
};

export function hourInTimezone(instant: Date, timeZone: string): number | null {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hour: "2-digit",
      hourCycle: "h23",
    }).formatToParts(instant);
    const hour = Number(parts.find((p) => p.type === "hour")?.value);
    return Number.isFinite(hour) ? hour : null;
  } catch {
    return null;
  }
}

export function isOpsReportLocalHour(
  instant: Date = new Date(),
  timeZone = OPS_REPORT_TIMEZONE,
  hour = OPS_REPORT_LOCAL_HOUR,
): boolean {
  return hourInTimezone(instant, timeZone) === hour;
}

function opsEnvLabel(): string {
  if (process.env.VERCEL_ENV?.trim()) return process.env.VERCEL_ENV.trim();
  if (process.env.VERCEL === "1") return "vercel";
  return "local";
}

export function opsReportDayKey(instant: Date = new Date()): string {
  return dateInTimezone(instant, OPS_REPORT_TIMEZONE);
}

export function opsReportStateRedisKey(
  instant: Date = new Date(),
  env = opsEnvLabel(),
): string {
  return `ops:cron:daily-report:${env}:${opsReportDayKey(instant)}`;
}

/** @deprecated Use opsReportStateRedisKey — kept for older tests expecting day-only key shape helper. */
export function opsReportDedupeKey(instant: Date = new Date()): string {
  return `ops:cron:daily-report:${opsReportDayKey(instant)}`;
}

export function shouldAttemptDailyOpsReport(
  instant: Date,
  prior: DailyReportStateRecord | null,
): { attempt: true; mode: "primary" | "recovery" } | { attempt: false; reason: string } {
  const hour = hourInTimezone(instant, OPS_REPORT_TIMEZONE);
  if (hour === OPS_REPORT_LOCAL_HOUR) {
    return { attempt: true, mode: "primary" };
  }
  if (
    hour === OPS_REPORT_RECOVERY_HOUR &&
    prior &&
    (prior.state === "failed" || prior.state === "ambiguous")
  ) {
    return { attempt: true, mode: "recovery" };
  }
  if (hour === OPS_REPORT_RECOVERY_HOUR) {
    return { attempt: false, reason: "Recovery hour without failed prior state" };
  }
  return {
    attempt: false,
    reason: `Not ${OPS_REPORT_TIMEZONE} local hour ${OPS_REPORT_LOCAL_HOUR}`,
  };
}

export async function readDailyOpsReportState(
  instant: Date = new Date(),
): Promise<DailyReportStateRecord | null> {
  if (!redisCreds()) return null;
  const raw = await redisCommand(["GET", opsReportStateRedisKey(instant)]);
  if (typeof raw !== "string" || !raw) return null;
  try {
    return JSON.parse(raw) as DailyReportStateRecord;
  } catch {
    return null;
  }
}

/**
 * Begin a delivery attempt. Prevents concurrent duplicate sends via lease.
 * Allows retry when previous state is failed/ambiguous (or lease expired).
 */
export async function beginDailyOpsReportAttempt(
  instant: Date = new Date(),
): Promise<
  | { ok: true; key: string; mode: "primary" | "recovery" }
  | { ok: false; reason: string }
> {
  if (!redisCreds()) {
    return { ok: false, reason: "Redis unavailable" };
  }

  const key = opsReportStateRedisKey(instant);
  const prior = await readDailyOpsReportState(instant);
  const gate = shouldAttemptDailyOpsReport(instant, prior);
  if (!gate.attempt) return { ok: false, reason: gate.reason };

  if (prior?.state === "delivered") {
    return { ok: false, reason: "already delivered" };
  }

  const now = instant;
  if (
    prior?.state === "processing" &&
    prior.leaseExpiresAt &&
    Date.parse(prior.leaseExpiresAt) > now.getTime()
  ) {
    return { ok: false, reason: "in progress" };
  }

  const record: DailyReportStateRecord = {
    state: "processing",
    updatedAt: now.toISOString(),
    leaseExpiresAt: new Date(now.getTime() + OPS_REPORT_LEASE_SEC * 1000).toISOString(),
    env: opsEnvLabel(),
    day: opsReportDayKey(instant),
  };

  // Compare-and-set via GET+SET is racy without Lua; use NX when no prior,
  // otherwise require prior was failed/ambiguous/expired processing.
  if (!prior) {
    const result = await redisCommand([
      "SET",
      key,
      JSON.stringify(record),
      "EX",
      OPS_REPORT_STATE_TTL_SEC,
      "NX",
    ]);
    if (result !== "OK" && result !== true) {
      return { ok: false, reason: "concurrent claim" };
    }
    return { ok: true, key, mode: gate.mode };
  }

  // Re-read and overwrite only if still retryable (best-effort; lease covers overlap).
  const latest = await readDailyOpsReportState(instant);
  if (latest?.state === "delivered") {
    return { ok: false, reason: "already delivered" };
  }
  if (
    latest?.state === "processing" &&
    latest.leaseExpiresAt &&
    Date.parse(latest.leaseExpiresAt) > now.getTime()
  ) {
    return { ok: false, reason: "in progress" };
  }
  await redisCommand([
    "SET",
    key,
    JSON.stringify(record),
    "EX",
    OPS_REPORT_STATE_TTL_SEC,
  ]);
  return { ok: true, key, mode: gate.mode };
}

export async function markDailyOpsReportDelivered(
  instant: Date,
  deliveredCount: number,
  failedCount: number,
): Promise<void> {
  if (!redisCreds()) return;
  const record: DailyReportStateRecord = {
    state: failedCount > 0 && deliveredCount === 0 ? "failed" : "delivered",
    updatedAt: new Date().toISOString(),
    deliveredCount,
    failedCount,
    env: opsEnvLabel(),
    day: opsReportDayKey(instant),
  };
  // Partial delivery: mark ambiguous so recovery can retry remaining admins.
  if (deliveredCount > 0 && failedCount > 0) {
    record.state = "ambiguous";
    record.error = "partial delivery";
  }
  await redisCommand([
    "SET",
    opsReportStateRedisKey(instant),
    JSON.stringify(record),
    "EX",
    OPS_REPORT_STATE_TTL_SEC,
  ]);
}

export async function markDailyOpsReportFailed(
  instant: Date,
  error: string,
): Promise<void> {
  if (!redisCreds()) return;
  const record: DailyReportStateRecord = {
    state: "failed",
    updatedAt: new Date().toISOString(),
    error: error.slice(0, 200),
    env: opsEnvLabel(),
    day: opsReportDayKey(instant),
  };
  await redisCommand([
    "SET",
    opsReportStateRedisKey(instant),
    JSON.stringify(record),
    "EX",
    OPS_REPORT_STATE_TTL_SEC,
  ]);
}

export async function markDailyOpsReportAmbiguous(
  instant: Date,
  error: string,
): Promise<void> {
  if (!redisCreds()) return;
  const record: DailyReportStateRecord = {
    state: "ambiguous",
    updatedAt: new Date().toISOString(),
    error: error.slice(0, 200),
    env: opsEnvLabel(),
    day: opsReportDayKey(instant),
  };
  await redisCommand([
    "SET",
    opsReportStateRedisKey(instant),
    JSON.stringify(record),
    "EX",
    OPS_REPORT_STATE_TTL_SEC,
  ]);
}

/** @deprecated Phase C claim — prefer beginDailyOpsReportAttempt. */
export async function claimDailyOpsReportSlot(
  instant: Date = new Date(),
): Promise<{ ok: true; key: string } | { ok: false; reason: string }> {
  const result = await beginDailyOpsReportAttempt(instant);
  if (!result.ok) return result;
  return { ok: true, key: result.key };
}

/** Production-only Telegram delivery environments. */
export type DailyReportEnv = {
  VERCEL?: string;
  VERCEL_ENV?: string;
  TELEGRAM_NOTIFY_DISABLED?: string;
  TOKEN_TELEGRAM?: string;
};

export function canDeliverDailyOpsReport(
  env?: DailyReportEnv,
): boolean {
  const e = env ?? (process.env as DailyReportEnv);
  if (e.TELEGRAM_NOTIFY_DISABLED === "1") return false;
  if (!e.TOKEN_TELEGRAM?.trim()) return false;
  return shouldHandleTelegramUpdates(e);
}

export function cronAuthOk(
  request: Request,
  secret = process.env.CRON_SECRET?.trim() ?? "",
): boolean {
  if (!secret) return false;
  const header = request.headers.get("authorization") || "";
  return header === `Bearer ${secret}`;
}

/**
 * Scheduling note for operators (do not treat as activation).
 * Live cron must stay inactive until explicit approval after Codex audit.
 */
export const OPS_REPORT_SCHEDULE_LIMITATION = [
  "Vercel cron is UTC-only; Lisbon 07:00 with DST needs dual-hour UTC slots.",
  "Primary accept: Europe/Lisbon hour 07. Recovery accept: hour 08 if failed/ambiguous.",
  "vercel.json schedules 0/30 at UTC 6 and 7 to provide same-day retry chances.",
  "Telegram sendMessage is not exactly-once; state machine tracks delivery intent only.",
  "Automatic production activation remains blocked pending owner approval.",
].join(" ");
