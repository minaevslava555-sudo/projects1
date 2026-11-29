# Safe Public DEMO Deployment Checklist

Sequence for controlled rollout of `havenly-demo` without touching Production or existing Preview.

## 1) Branch isolation

- Work only from `feature/85h-gallery-motion-prototype`.
- Keep Production/Preview envs unchanged.
- Freeze merge-to-main until independent DEMO audit is passed.

## 2) Manual deployment only from verified commit SHA

Goal: avoid automatic deployments of unreviewed code.

- Keep `Build Command: exit 1` while staging and auditing.
- Deploy only by explicit operator action from one verified commit SHA.
- In Vercel Project Settings:
  - Disable auto-deploy from Git when available on the current plan.
  - If auto-deploy toggle is unavailable on the current plan, treat it as a deployment gate: do not connect `havenly-demo` to a branch that receives ongoing commits, and redeploy only from a manually selected audited commit.
- Record the deployed commit SHA in release notes/checklist before enabling public access.

## 3) Mandatory pre-build gates (must pass before removing `exit 1`)

### Project identity and system env access

- Confirm trusted pin in `lib/public-demo.ts` equals the real `havenly-demo` project id.
- Confirm runtime has system `VERCEL_PROJECT_ID` (provided by Vercel, not user-defined).
- Confirm `resolvePublicDemoMode()` returns `demo` only for trusted system identity.
- Deployment gate: if independent protection against missing DEMO flags + missing system identity needs additional Vercel controls on the current plan, do not publish until those controls are defined and documented.

### DEMO dual flags

- `HAVENLY_PUBLIC_DEMO=1`
- `NEXT_PUBLIC_HAVENLY_PUBLIC_DEMO=1`
- `HAVENLY_DEMO_PROJECT_ID=<trusted id>`

### Credential vacuum

Ensure these are unset in `havenly-demo`:

- Telegram: `TOKEN_TELEGRAM`, `TELEGRAM_ADMIN_CHAT_ID`, `TELEGRAM_WEBHOOK_URL`
- OpenAI/agent: `API_GPT`
- Supabase: `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`
- Redis/KV aliases: `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`, `KV_REST_API_URL`, `KV_REST_API_TOKEN`, `KV_REST_API_READ_ONLY_TOKEN`, `KV_URL`, `REDIS_URL`
- Admin: `ADMIN_LOGIN`, `ADMIN_PASSWORD`
- Turnstile: `NEXT_PUBLIC_TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET_KEY`
- Draft/cron: `BOOKING_DRAFT_SECRET`, `CRON_SECRET`

## 4) DEMO UI flags

- `NEXT_PUBLIC_CLEANING_V1_BOOKING_ENABLED=true`
- `NEXT_PUBLIC_CLEANING_V1_ORDERS_ENABLED=true`
- `NEXT_PUBLIC_MASSAGE_V1_UI_ENABLED=true`
- `NEXT_PUBLIC_MASSAGE_V1_ORDERS_ENABLED=true`
- `NEXT_PUBLIC_MASSAGE_V1_EQUIPMENT_BOOKABLE=true`
- `NEXT_PUBLIC_MASSAGE_V1_PREMIUM_WELLNESS_BOOKABLE=true`

## 5) Verified commit quality gates

- Full regression suite pass.
- TypeScript pass.
- Build pass.
- `git diff --check` clean.

## 6) Controlled deployment enablement

- Remove `Build Command: exit 1` only after all gates above are passed.
- Trigger one controlled deployment from the verified commit SHA.
- Re-enable deployment guard immediately if any post-deploy check fails.

## 7) Cloud verification (post-deploy)

- DEMO banner visible in EN and pt-PT.
- `/api/*`, `/admin`, `/chat` denied.
- Zero booking payload transmission in browser network.
- No PII path in DEMO handyman flow (preset-only options, no photos, no free-text input).
- No active external contact links in DEMO (WhatsApp/tel/mailto).
- Telegram/integrations remain blocked.

