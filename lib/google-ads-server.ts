import { resolvePublicDemoMode, type PublicDemoEnv } from "@/lib/public-demo";

export type GoogleAdsServerRuntime = {
  vercelProduction: boolean;
  demoBlocked: boolean;
};

/** Server-only Production / DEMO flags for the client ads gate. */
export function readGoogleAdsServerRuntime(
  env: Record<string, string | undefined> = process.env,
): GoogleAdsServerRuntime {
  const targetEnv = env.VERCEL_TARGET_ENV?.trim();
  const vercelProduction =
    env.VERCEL === "1" &&
    env.VERCEL_ENV === "production" &&
    env.NODE_ENV === "production" &&
    (!targetEnv || targetEnv === "production");
  const demo = resolvePublicDemoMode(env as PublicDemoEnv);
  const demoBlocked = demo.isDemo || demo.mustBlockIntegrations;
  return { vercelProduction, demoBlocked };
}
