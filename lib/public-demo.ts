/**
 * HAVENLY Safe Public DEMO — security boundary.
 *
 * Modes:
 * - normal  — Prod / Preview / local without DEMO intent
 * - demo    — explicit dual flags + (on Vercel) trusted project pin + credential vacuum
 * - invalid — misconfiguration; blocks API/integrations; never falls through to normal
 *
 * VERCEL_ENV is not a security gate. Project identity uses VERCEL_PROJECT_ID
 * (system-provided) matched against TRUSTED_HAVENLY_DEMO_PROJECT_ID.
 *
 * Trusted pin must stay bound to Vercel's system VERCEL_PROJECT_ID and never to
 * user-provided aliases.
 */

export type PublicDemoMode = "normal" | "demo" | "invalid";

export type PublicDemoReason =
  | "ok-normal"
  | "ok-demo-local"
  | "ok-demo-vercel"
  | "local-dev-opt-in-required"
  | "local-dev-opt-in-non-development"
  | "flag-mismatch"
  | "credentials-present"
  | "pin-unresolved"
  | "pin-mismatch"
  | "known-demo-project-without-flags"
  | "flags-on-wrong-project"
  | "env-pin-mismatch";

/** Dangerous credentials that must be absent in DEMO (including aliases). */
export const PUBLIC_DEMO_FORBIDDEN_ENV_KEYS = [
  // Telegram
  "TOKEN_TELEGRAM",
  "TELEGRAM_ADMIN_CHAT_ID",
  "TELEGRAM_WEBHOOK_URL",
  // OpenAI / agent
  "API_GPT",
  // Supabase
  "NEXT_PUBLIC_SUPABASE_URL",
  "NEXT_PUBLIC_SUPABASE_ANON_KEY",
  "SUPABASE_SERVICE_ROLE_KEY",
  // Redis / Upstash / Vercel KV aliases
  "UPSTASH_REDIS_REST_URL",
  "UPSTASH_REDIS_REST_TOKEN",
  "KV_REST_API_URL",
  "KV_REST_API_TOKEN",
  "KV_REST_API_READ_ONLY_TOKEN",
  "KV_URL",
  "REDIS_URL",
  // Admin
  "ADMIN_LOGIN",
  "ADMIN_PASSWORD",
  // Turnstile
  "NEXT_PUBLIC_TURNSTILE_SITE_KEY",
  "TURNSTILE_SECRET_KEY",
  // Booking draft / cron
  "BOOKING_DRAFT_SECRET",
  "CRON_SECRET",
] as const;

export type PublicDemoForbiddenKey =
  (typeof PUBLIC_DEMO_FORBIDDEN_ENV_KEYS)[number];

/**
 * Trusted Vercel system project id for the dedicated public DEMO project.
 *
 * Dedicated Safe Public DEMO project id (`havenly-demo`).
 * This value is compared with Vercel's system `VERCEL_PROJECT_ID` at runtime.
 */
export const TRUSTED_HAVENLY_DEMO_PROJECT_ID =
  "prj_G2ah7NNEWehWZ7xbNBzJfQqqodlg";

export type PublicDemoEnv = {
  HAVENLY_PUBLIC_DEMO?: string;
  NEXT_PUBLIC_HAVENLY_PUBLIC_DEMO?: string;
  HAVENLY_PUBLIC_DEMO_LOCAL_DEV_OPT_IN?: string;
  HAVENLY_DEMO_PROJECT_ID?: string;
  VERCEL_PROJECT_ID?: string;
  VERCEL?: string;
  NODE_ENV?: string;
} & Partial<Record<PublicDemoForbiddenKey, string | undefined>>;

export type PublicDemoResolution = {
  mode: PublicDemoMode;
  reason: PublicDemoReason;
  /** True when mode is demo (safe to show DEMO UX / allow local wizard success). */
  isDemo: boolean;
  /** True when API, admin, chat, and external integrations must be denied. */
  mustDenySensitiveRoutes: boolean;
  /** True when Telegram / other outbound integrations must not start. */
  mustBlockIntegrations: boolean;
  forbiddenKeysPresent: PublicDemoForbiddenKey[];
  trustedProjectIdAvailable: boolean;
  vercelProjectIdPresent: boolean;
  onVercel: boolean;
};

function flagOn(value: string | undefined): boolean {
  return value === "1";
}

function readEnv(env?: PublicDemoEnv): PublicDemoEnv {
  return env ?? (process.env as PublicDemoEnv);
}

export function listPresentForbiddenCredentials(
  env?: PublicDemoEnv,
): PublicDemoForbiddenKey[] {
  const e = readEnv(env);
  const present: PublicDemoForbiddenKey[] = [];
  for (const key of PUBLIC_DEMO_FORBIDDEN_ENV_KEYS) {
    const raw = e[key];
    if (typeof raw === "string" && raw.trim() !== "") {
      present.push(key);
    }
  }
  return present;
}

export function isTrustedDemoProjectIdResolved(
  trustedId: string = TRUSTED_HAVENLY_DEMO_PROJECT_ID,
): boolean {
  return trustedId.trim() !== "";
}

/**
 * Client-safe UX gate. Server authority is `resolvePublicDemoMode` / proxy.
 * Never treat this alone as a security boundary.
 */
export function isPublicDemoClient(): boolean {
  return process.env.NEXT_PUBLIC_HAVENLY_PUBLIC_DEMO === "1";
}

export function resolvePublicDemoMode(
  env?: PublicDemoEnv,
  trustedProjectId: string = TRUSTED_HAVENLY_DEMO_PROJECT_ID,
): PublicDemoResolution {
  const e = readEnv(env);
  const serverFlag = flagOn(e.HAVENLY_PUBLIC_DEMO);
  const publicFlag = flagOn(e.NEXT_PUBLIC_HAVENLY_PUBLIC_DEMO);
  const flagsOn = serverFlag && publicFlag;
  const flagsMismatch = serverFlag !== publicFlag;

  const onVercel = Boolean(e.VERCEL);
  const nodeEnv = (e.NODE_ENV ?? "").trim();
  const isDevelopment = nodeEnv === "development";
  const localDevOptIn = flagOn(e.HAVENLY_PUBLIC_DEMO_LOCAL_DEV_OPT_IN);
  const trustedPin = trustedProjectId.trim();
  const trustedAvailable = trustedPin !== "";
  const actual = (e.VERCEL_PROJECT_ID ?? "").trim();
  const vercelProjectIdPresent = actual !== "";
  const envPin = (e.HAVENLY_DEMO_PROJECT_ID ?? "").trim();

  const forbiddenKeysPresent = listPresentForbiddenCredentials(e);
  const hasForbidden = forbiddenKeysPresent.length > 0;

  const base = {
    forbiddenKeysPresent,
    trustedProjectIdAvailable: trustedAvailable,
    vercelProjectIdPresent,
    onVercel,
  };

  const deny = (
    reason: PublicDemoReason,
  ): PublicDemoResolution => ({
    mode: "invalid",
    reason,
    isDemo: false,
    mustDenySensitiveRoutes: true,
    mustBlockIntegrations: true,
    ...base,
  });

  const demo = (reason: PublicDemoReason): PublicDemoResolution => ({
    mode: "demo",
    reason,
    isDemo: true,
    mustDenySensitiveRoutes: true,
    mustBlockIntegrations: true,
    ...base,
  });

  const normal = (): PublicDemoResolution => ({
    mode: "normal",
    reason: "ok-normal",
    isDemo: false,
    mustDenySensitiveRoutes: false,
    mustBlockIntegrations: false,
    ...base,
  });

  if (flagsMismatch) {
    return deny("flag-mismatch");
  }

  // Known DEMO project identity (only when the trusted pin is resolved).
  // Missing both DEMO flags must NOT treat a known DEMO project as normal.
  if (trustedAvailable && actual && actual === trustedPin) {
    if (!flagsOn) {
      return deny("known-demo-project-without-flags");
    }
    if (envPin && envPin !== trustedPin) {
      return deny("env-pin-mismatch");
    }
    if (hasForbidden) {
      return deny("credentials-present");
    }
    return demo("ok-demo-vercel");
  }

  if (flagsOn) {
    if (hasForbidden) {
      return deny("credentials-present");
    }

    // Local-only DEMO is allowed strictly for explicit development opt-in.
    if (!onVercel && !actual) {
      if (!localDevOptIn) {
        return deny("local-dev-opt-in-required");
      }
      if (!isDevelopment) {
        return deny("local-dev-opt-in-non-development");
      }
      return demo("ok-demo-local");
    }

    // Cloud / system-identified runtimes must match trusted Vercel project id.
    if (!trustedAvailable) {
      // Cannot safely pin identity — fail closed (deployment blocker).
      return deny("pin-unresolved");
    }
    if (!actual || actual !== trustedPin) {
      return deny("flags-on-wrong-project");
    }
    if (envPin && envPin !== trustedPin) {
      return deny("env-pin-mismatch");
    }
    return demo("ok-demo-vercel");
  }

  // Env pin set without flags on a non-matching / unknown project → invalid
  // only when it claims a pin that conflicts with trusted identity availability.
  if (envPin) {
    if (trustedAvailable && envPin !== trustedPin) {
      return deny("env-pin-mismatch");
    }
    if (trustedAvailable && actual && actual === envPin && actual === trustedPin) {
      // Should have been caught above as known-demo-project-without-flags.
      return deny("known-demo-project-without-flags");
    }
    if (onVercel && trustedAvailable && actual && actual !== trustedPin && envPin === trustedPin) {
      // Claiming demo pin while running elsewhere.
      return deny("pin-mismatch");
    }
  }

  return normal();
}

export function demoDeniedResponse(init?: {
  status?: number;
  message?: string;
}): Response {
  const status = init?.status ?? 403;
  const message =
    init?.message ?? "This endpoint is unavailable in the public demonstration.";
  return Response.json(
    { ok: false, error: message, demo: true },
    {
      status,
      headers: {
        "Cache-Control": "no-store",
      },
    },
  );
}

/**
 * Boot-time assert for instrumentation. Throws on invalid configuration so
 * external integrations never start under a misconfigured DEMO boundary.
 * Returns the resolution for callers that still need the mode.
 */
export function assertPublicDemoBootSafe(
  env?: PublicDemoEnv,
  trustedProjectId: string = TRUSTED_HAVENLY_DEMO_PROJECT_ID,
): PublicDemoResolution {
  const resolution = resolvePublicDemoMode(env, trustedProjectId);
  if (resolution.mode === "invalid") {
    const keys =
      resolution.forbiddenKeysPresent.length > 0
        ? ` forbidden=[${resolution.forbiddenKeysPresent.join(",")}]`
        : "";
    throw new Error(
      `HAVENLY public DEMO configuration invalid (${resolution.reason})${keys}`,
    );
  }
  return resolution;
}

/** Paths that must be denied in demo / invalid modes (API + admin + chat). */
export function isPublicDemoDeniedPath(pathname: string): boolean {
  if (pathname === "/api" || pathname.startsWith("/api/")) return true;
  if (pathname === "/admin" || pathname.startsWith("/admin/")) return true;
  if (pathname === "/chat" || pathname.startsWith("/chat/")) return true;
  return false;
}
