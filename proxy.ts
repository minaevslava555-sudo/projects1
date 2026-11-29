import {
  demoDeniedResponse,
  isPublicDemoDeniedPath,
  resolvePublicDemoMode,
} from "@/lib/public-demo";
import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";

/**
 * Next.js 16 proxy (Node runtime) — Safe Public DEMO boundary.
 * Default-deny all /api/*, /admin, /chat when mode is demo or invalid.
 * Normal mode is a no-op (Prod / Preview unchanged).
 */
export function proxy(request: NextRequest) {
  const resolution = resolvePublicDemoMode();
  if (!resolution.mustDenySensitiveRoutes) {
    return NextResponse.next();
  }

  const { pathname } = request.nextUrl;
  if (!isPublicDemoDeniedPath(pathname)) {
    return NextResponse.next();
  }

  return demoDeniedResponse({
    message:
      resolution.mode === "invalid"
        ? "Service unavailable due to invalid demonstration configuration."
        : "This endpoint is unavailable in the public demonstration.",
  });
}

export const config = {
  matcher: ["/api/:path*", "/admin", "/admin/:path*", "/chat", "/chat/:path*"],
};
