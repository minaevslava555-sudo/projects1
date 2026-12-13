/**
 * Telegram channel / notify gating — pure env decisions (no Bot API calls).
 *
 * Commercial V1-Lite: outbound order sendMessage only. Inbound administration
 * (webhook POST, setWebhook, polling, npm run bot) is denied unconditionally.
 *
 * Isolated local TEST notifications require TELEGRAM_LOCAL_TEST=1 (non-Vercel).
 * Default local must not send commercial notifications.
 *
 * Preview / DEMO / invalid DEMO never send commercial notifications and never
 * start Telegram side effects. TELEGRAM_WEBHOOK_URL is not a safety gate.
 */

import {
  resolvePublicDemoMode,
  type PublicDemoEnv,
} from "@/lib/public-demo";

export type TelegramRuntimeEnv = {
  TOKEN_TELEGRAM?: string;
  TELEGRAM_NOTIFY_DISABLED?: string;
  /** Explicit isolated local TEST opt-in. Ignored on Vercel. Must be exactly "1". */
  TELEGRAM_LOCAL_TEST?: string;
  VERCEL?: string;
  VERCEL_ENV?: string;
} & PublicDemoEnv;

function readEnv(env?: TelegramRuntimeEnv): TelegramRuntimeEnv {
  // process.env is NodeJS.ProcessEnv (string index signature) — not assignable
  // to a closed optional-key object under strict excess checks.
  return env ?? (process.env as TelegramRuntimeEnv);
}

function isPublicDemoBlockingTelegram(env: TelegramRuntimeEnv): boolean {
  return resolvePublicDemoMode(env).mustBlockIntegrations;
}

export function isTelegramNotifyDisabled(env?: TelegramRuntimeEnv): boolean {
  return readEnv(env).TELEGRAM_NOTIFY_DISABLED === "1";
}

function isIsolatedLocalTelegramTest(env: TelegramRuntimeEnv): boolean {
  return !env.VERCEL && env.TELEGRAM_LOCAL_TEST === "1";
}

/** On Vercel, only the Production deployment is trusted for commercial notify. */
function isTrustedVercelProduction(env: TelegramRuntimeEnv): boolean {
  return Boolean(env.VERCEL) && env.VERCEL_ENV === "production";
}

/**
 * Commercial V1-Lite never registers a webhook (GET /api/telegram, instrumentation).
 */
export function shouldRegisterTelegramWebhook(_env?: TelegramRuntimeEnv): boolean {
  return false;
}

/**
 * Next.js instrumentation must not start polling or setWebhook.
 */
export function shouldStartTelegramFromInstrumentation(
  _env?: TelegramRuntimeEnv,
): boolean {
  return false;
}

/**
 * Inbound long-polling is denied in every environment, including npm run bot.
 */
export function shouldStartTelegramPolling(_env?: TelegramRuntimeEnv): boolean {
  return false;
}

/**
 * Inbound webhook updates and ops administration are disabled at server level.
 */
export function shouldHandleTelegramUpdates(_env?: TelegramRuntimeEnv): boolean {
  return false;
}

/**
 * Outgoing commercial order notifications (sendMessage), independent of inbound.
 * Production Vercel, or explicit isolated local TEST (TELEGRAM_LOCAL_TEST=1).
 * Preview / DEMO / default local / notify-disabled always deny.
 */
export function shouldSendCommercialTelegramNotify(
  env?: TelegramRuntimeEnv,
): boolean {
  const e = readEnv(env);
  if (isPublicDemoBlockingTelegram(e)) return false;
  if (isTelegramNotifyDisabled(e)) return false;
  if (!e.TOKEN_TELEGRAM?.trim()) return false;
  if (e.VERCEL) {
    return isTrustedVercelProduction(e);
  }
  return isIsolatedLocalTelegramTest(e);
}
