import { getBrowserLocalStorage, readEffectiveConsent } from "@/lib/consent";
import {
  readGoogleAdsClientConfig,
  reportGoogleAdsLeadConversion,
  type ReportConversionResult,
} from "@/lib/google-ads";
import type { GoogleAdsServerRuntime } from "@/lib/google-ads-server";

export function reportBrowserGoogleAdsLeadConversion(input: {
  orderRef: string;
  orderId: string;
  server: GoogleAdsServerRuntime;
}): ReportConversionResult {
  if (typeof window === "undefined") {
    return { status: "skipped", reason: "no-window" };
  }
  try {
    const storage = getBrowserLocalStorage();
    return reportGoogleAdsLeadConversion({
      orderRef: input.orderRef,
      orderId: input.orderId,
      runtime: {
        vercelProduction: input.server.vercelProduction,
        demoBlocked: input.server.demoBlocked,
        hostname: window.location.hostname,
        config: readGoogleAdsClientConfig(),
        consent: readEffectiveConsent(),
      },
      storage,
      gtag: typeof window.gtag === "function" ? window.gtag : null,
    });
  } catch {
    return { status: "skipped", reason: "analytics-error" };
  }
}
