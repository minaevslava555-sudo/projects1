"use client";

import {
  createContext,
  useContext,
  useEffect,
  type ReactNode,
} from "react";
import { setGoogleAdsCollectionDisabled } from "@/lib/google-ads";
import type { GoogleAdsServerRuntime } from "@/lib/google-ads-server";

const AdsRuntimeContext = createContext<GoogleAdsServerRuntime>({
  vercelProduction: false,
  demoBlocked: true,
});

export function AdsRuntimeProvider({
  runtime,
  children,
}: {
  runtime: GoogleAdsServerRuntime;
  children: ReactNode;
}) {
  useEffect(() => {
    if (!runtime.vercelProduction || runtime.demoBlocked) {
      setGoogleAdsCollectionDisabled(true);
    }
  }, [runtime.demoBlocked, runtime.vercelProduction]);

  return (
    <AdsRuntimeContext.Provider value={runtime}>
      {children}
    </AdsRuntimeContext.Provider>
  );
}

export function useAdsRuntime(): GoogleAdsServerRuntime {
  return useContext(AdsRuntimeContext);
}
