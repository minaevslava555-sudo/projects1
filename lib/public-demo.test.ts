import assert from "node:assert/strict";
import { test } from "node:test";
import {
  TRUSTED_HAVENLY_DEMO_PROJECT_ID,
  assertPublicDemoBootSafe,
  demoDeniedResponse,
  isPublicDemoDeniedPath,
  listPresentForbiddenCredentials,
  resolvePublicDemoMode,
  type PublicDemoEnv,
} from "@/lib/public-demo";

const DEMO_PROJECT = "prj_G2ah7NNEWehWZ7xbNBzJfQqqodlg";

function env(partial: PublicDemoEnv): PublicDemoEnv {
  return partial;
}

test("normal: no flags, no pin, no vercel → normal", () => {
  const r = resolvePublicDemoMode(env({}), "");
  assert.equal(r.mode, "normal");
  assert.equal(r.isDemo, false);
  assert.equal(r.mustDenySensitiveRoutes, false);
  assert.equal(r.mustBlockIntegrations, false);
});

test("flag mismatch (server only) → invalid, denies routes", () => {
  const r = resolvePublicDemoMode(
    env({ HAVENLY_PUBLIC_DEMO: "1" }),
    DEMO_PROJECT,
  );
  assert.equal(r.mode, "invalid");
  assert.equal(r.reason, "flag-mismatch");
  assert.equal(r.mustDenySensitiveRoutes, true);
  assert.equal(r.mustBlockIntegrations, true);
  assert.equal(r.isDemo, false);
});

test("flag mismatch (public only) → invalid", () => {
  const r = resolvePublicDemoMode(
    env({ NEXT_PUBLIC_HAVENLY_PUBLIC_DEMO: "1" }),
    DEMO_PROJECT,
  );
  assert.equal(r.mode, "invalid");
  assert.equal(r.reason, "flag-mismatch");
});

test("dual flags + production runtime + missing system VERCEL vars → invalid", () => {
  const r = resolvePublicDemoMode(
    env({
      HAVENLY_PUBLIC_DEMO: "1",
      NEXT_PUBLIC_HAVENLY_PUBLIC_DEMO: "1",
      NODE_ENV: "production",
    }),
    DEMO_PROJECT,
  );
  assert.equal(r.mode, "invalid");
  assert.equal(r.reason, "local-dev-opt-in-required");
});

test("local opt-in in production runtime is invalid", () => {
  const r = resolvePublicDemoMode(
    env({
      HAVENLY_PUBLIC_DEMO: "1",
      NEXT_PUBLIC_HAVENLY_PUBLIC_DEMO: "1",
      HAVENLY_PUBLIC_DEMO_LOCAL_DEV_OPT_IN: "1",
      NODE_ENV: "production",
    }),
    DEMO_PROJECT,
  );
  assert.equal(r.mode, "invalid");
  assert.equal(r.reason, "local-dev-opt-in-non-development");
});

test("correct local development DEMO opt-in → demo", () => {
  const r = resolvePublicDemoMode(
    env({
      HAVENLY_PUBLIC_DEMO: "1",
      NEXT_PUBLIC_HAVENLY_PUBLIC_DEMO: "1",
      HAVENLY_PUBLIC_DEMO_LOCAL_DEV_OPT_IN: "1",
      NODE_ENV: "development",
    }),
    DEMO_PROJECT,
  );
  assert.equal(r.mode, "demo");
  assert.equal(r.reason, "ok-demo-local");
  assert.equal(r.isDemo, true);
  assert.equal(r.mustDenySensitiveRoutes, true);
  assert.equal(r.mustBlockIntegrations, true);
});

test("local dual flags + TOKEN_TELEGRAM → invalid credentials", () => {
  const r = resolvePublicDemoMode(
    env({
      HAVENLY_PUBLIC_DEMO: "1",
      NEXT_PUBLIC_HAVENLY_PUBLIC_DEMO: "1",
      HAVENLY_PUBLIC_DEMO_LOCAL_DEV_OPT_IN: "1",
      NODE_ENV: "development",
      TOKEN_TELEGRAM: "tok-fake-demo",
    }),
    DEMO_PROJECT,
  );
  assert.equal(r.mode, "invalid");
  assert.equal(r.reason, "credentials-present");
  assert.ok(r.forbiddenKeysPresent.includes("TOKEN_TELEGRAM"));
});

test("credential vacuum detects Upstash and KV aliases", () => {
  const present = listPresentForbiddenCredentials(
    env({
      UPSTASH_REDIS_REST_URL: "https://example.upstash.io",
      KV_REST_API_TOKEN: "kv-tok",
      KV_URL: "redis://example",
      BOOKING_DRAFT_SECRET: "x".repeat(32),
      CRON_SECRET: "cron",
      API_GPT: "sk-fake",
      ADMIN_LOGIN: "admin",
      ADMIN_PASSWORD: "secret",
      NEXT_PUBLIC_SUPABASE_URL: "https://x.supabase.co",
      SUPABASE_SERVICE_ROLE_KEY: "sb_secret_fake",
      NEXT_PUBLIC_SUPABASE_ANON_KEY: "anon",
      TURNSTILE_SECRET_KEY: "ts",
      NEXT_PUBLIC_TURNSTILE_SITE_KEY: "site",
      TELEGRAM_ADMIN_CHAT_ID: "1",
      TELEGRAM_WEBHOOK_URL: "https://example.com",
    }),
  );
  assert.ok(present.includes("UPSTASH_REDIS_REST_URL"));
  assert.ok(present.includes("KV_REST_API_TOKEN"));
  assert.ok(present.includes("KV_URL"));
  assert.ok(present.includes("BOOKING_DRAFT_SECRET"));
  assert.ok(present.includes("CRON_SECRET"));
  assert.ok(present.includes("API_GPT"));
  assert.ok(present.includes("ADMIN_LOGIN"));
  assert.ok(present.includes("ADMIN_PASSWORD"));
  assert.ok(present.includes("NEXT_PUBLIC_SUPABASE_URL"));
  assert.ok(present.includes("SUPABASE_SERVICE_ROLE_KEY"));
  assert.ok(present.includes("TURNSTILE_SECRET_KEY"));
  assert.ok(present.includes("TELEGRAM_ADMIN_CHAT_ID"));
});

test("whitespace-only credential values are ignored", () => {
  const present = listPresentForbiddenCredentials(
    env({ TOKEN_TELEGRAM: "   ", API_GPT: "" }),
  );
  assert.deepEqual(present, []);
});

test("Vercel + dual flags + missing VERCEL_PROJECT_ID → invalid (do not assume id exists)", () => {
  const r = resolvePublicDemoMode(
    env({
      HAVENLY_PUBLIC_DEMO: "1",
      NEXT_PUBLIC_HAVENLY_PUBLIC_DEMO: "1",
      VERCEL: "1",
    }),
    DEMO_PROJECT,
  );
  assert.equal(r.mode, "invalid");
  assert.equal(r.reason, "flags-on-wrong-project");
  assert.equal(r.vercelProjectIdPresent, false);
});

test("Vercel + dual flags + mismatched project id → invalid", () => {
  const r = resolvePublicDemoMode(
    env({
      HAVENLY_PUBLIC_DEMO: "1",
      NEXT_PUBLIC_HAVENLY_PUBLIC_DEMO: "1",
      VERCEL: "1",
      VERCEL_PROJECT_ID: "prj_production",
    }),
    DEMO_PROJECT,
  );
  assert.equal(r.mode, "invalid");
  assert.equal(r.reason, "flags-on-wrong-project");
});

test("dual flags cannot be promoted by HAVENLY_DEMO_PROJECT_ID without matching VERCEL_PROJECT_ID", () => {
  const r = resolvePublicDemoMode(
    env({
      HAVENLY_PUBLIC_DEMO: "1",
      NEXT_PUBLIC_HAVENLY_PUBLIC_DEMO: "1",
      VERCEL: "1",
      // User env claims trusted project, but system project id is different.
      HAVENLY_DEMO_PROJECT_ID: DEMO_PROJECT,
      VERCEL_PROJECT_ID: "prj_other_project",
    }),
    DEMO_PROJECT,
  );
  assert.equal(r.mode, "invalid");
  assert.equal(r.reason, "flags-on-wrong-project");
});

test("Vercel known DEMO project + matching flags + vacuum → demo", () => {
  const r = resolvePublicDemoMode(
    env({
      HAVENLY_PUBLIC_DEMO: "1",
      NEXT_PUBLIC_HAVENLY_PUBLIC_DEMO: "1",
      VERCEL: "1",
      VERCEL_PROJECT_ID: DEMO_PROJECT,
      HAVENLY_DEMO_PROJECT_ID: DEMO_PROJECT,
    }),
    DEMO_PROJECT,
  );
  assert.equal(r.mode, "demo");
  assert.equal(r.reason, "ok-demo-vercel");
  assert.equal(r.isDemo, true);
});

test("known DEMO project without either DEMO flag → invalid (not normal)", () => {
  const r = resolvePublicDemoMode(
    env({
      VERCEL: "1",
      VERCEL_PROJECT_ID: DEMO_PROJECT,
    }),
    DEMO_PROJECT,
  );
  assert.equal(r.mode, "invalid");
  assert.equal(r.reason, "known-demo-project-without-flags");
  assert.equal(r.mustDenySensitiveRoutes, true);
  assert.notEqual(r.mode, "normal");
});

test("known DEMO project + flags + credentials → invalid", () => {
  const r = resolvePublicDemoMode(
    env({
      HAVENLY_PUBLIC_DEMO: "1",
      NEXT_PUBLIC_HAVENLY_PUBLIC_DEMO: "1",
      VERCEL: "1",
      VERCEL_PROJECT_ID: DEMO_PROJECT,
      UPSTASH_REDIS_REST_TOKEN: "tok",
    }),
    DEMO_PROJECT,
  );
  assert.equal(r.mode, "invalid");
  assert.equal(r.reason, "credentials-present");
});

test("env pin mismatch against trusted id → invalid", () => {
  const r = resolvePublicDemoMode(
    env({
      HAVENLY_PUBLIC_DEMO: "1",
      NEXT_PUBLIC_HAVENLY_PUBLIC_DEMO: "1",
      VERCEL: "1",
      VERCEL_PROJECT_ID: DEMO_PROJECT,
      HAVENLY_DEMO_PROJECT_ID: "prj_other",
    }),
    DEMO_PROJECT,
  );
  assert.equal(r.mode, "invalid");
  assert.equal(r.reason, "env-pin-mismatch");
});

test("Prod-like Vercel without DEMO flags → normal", () => {
  const r = resolvePublicDemoMode(
    env({
      VERCEL: "1",
      VERCEL_PROJECT_ID: "prj_production",
      TOKEN_TELEGRAM: "tok-prod",
      API_GPT: "sk",
    }),
    DEMO_PROJECT,
  );
  assert.equal(r.mode, "normal");
  assert.equal(r.mustDenySensitiveRoutes, false);
});

test("assertPublicDemoBootSafe throws on invalid, returns on demo/normal", () => {
  assert.throws(
    () =>
      assertPublicDemoBootSafe(
        env({ HAVENLY_PUBLIC_DEMO: "1" }),
        DEMO_PROJECT,
      ),
    /flag-mismatch/,
  );

  const localDemo = assertPublicDemoBootSafe(
    env({
      HAVENLY_PUBLIC_DEMO: "1",
      NEXT_PUBLIC_HAVENLY_PUBLIC_DEMO: "1",
      HAVENLY_PUBLIC_DEMO_LOCAL_DEV_OPT_IN: "1",
      NODE_ENV: "development",
    }),
    DEMO_PROJECT,
  );
  assert.equal(localDemo.mode, "demo");

  const normal = assertPublicDemoBootSafe(env({}), DEMO_PROJECT);
  assert.equal(normal.mode, "normal");
});

test("isPublicDemoDeniedPath covers api/admin/chat nested", () => {
  assert.equal(isPublicDemoDeniedPath("/api"), true);
  assert.equal(isPublicDemoDeniedPath("/api/order"), true);
  assert.equal(isPublicDemoDeniedPath("/api/order/draft"), true);
  assert.equal(isPublicDemoDeniedPath("/admin"), true);
  assert.equal(isPublicDemoDeniedPath("/admin/login"), true);
  assert.equal(isPublicDemoDeniedPath("/chat"), true);
  assert.equal(isPublicDemoDeniedPath("/chat/session"), true);
  assert.equal(isPublicDemoDeniedPath("/"), false);
  assert.equal(isPublicDemoDeniedPath("/images/hero/a.webp"), false);
});

test("demoDeniedResponse returns JSON 403", async () => {
  const res = demoDeniedResponse();
  assert.equal(res.status, 403);
  const body = (await res.json()) as { ok: boolean; demo: boolean };
  assert.equal(body.ok, false);
  assert.equal(body.demo, true);
});

test("repo TRUSTED_HAVENLY_DEMO_PROJECT_ID is set to havenly-demo project", () => {
  assert.equal(
    TRUSTED_HAVENLY_DEMO_PROJECT_ID,
    DEMO_PROJECT,
    "Pin must match dedicated havenly-demo Vercel project id",
  );
  const demo = resolvePublicDemoMode(
    env({
      HAVENLY_PUBLIC_DEMO: "1",
      NEXT_PUBLIC_HAVENLY_PUBLIC_DEMO: "1",
      VERCEL: "1",
      VERCEL_PROJECT_ID: DEMO_PROJECT,
    }),
  );
  assert.equal(demo.mode, "demo");
  assert.equal(demo.reason, "ok-demo-vercel");
  assert.equal(demo.trustedProjectIdAvailable, true);
});
