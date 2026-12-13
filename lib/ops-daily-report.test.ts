import assert from "node:assert/strict";
import { test } from "node:test";
import {
  canDeliverDailyOpsReport,
  cronAuthOk,
  hourInTimezone,
  isOpsReportLocalHour,
  OPS_REPORT_SCHEDULE_LIMITATION,
  opsReportDedupeKey,
  opsReportStateRedisKey,
  shouldAttemptDailyOpsReport,
  type DailyReportStateRecord,
} from "./ops-daily-report";

test("cronAuthOk requires bearer CRON_SECRET", () => {
  assert.equal(
    cronAuthOk(new Request("http://x", { headers: { authorization: "Bearer s" } }), "s"),
    true,
  );
  assert.equal(
    cronAuthOk(new Request("http://x", { headers: { authorization: "Bearer x" } }), "s"),
    false,
  );
  assert.equal(cronAuthOk(new Request("http://x"), ""), false);
});

test("opsReportDedupeKey uses Europe/Lisbon calendar day", () => {
  const key = opsReportDedupeKey(new Date("2026-07-15T00:30:00Z"));
  assert.equal(key, "ops:cron:daily-report:2026-07-15");
});

test("opsReportStateRedisKey isolates by environment label", () => {
  const prev = process.env.VERCEL_ENV;
  process.env.VERCEL_ENV = "preview";
  try {
    const key = opsReportStateRedisKey(new Date("2026-07-15T06:00:00Z"));
    assert.match(key, /ops:cron:daily-report:preview:2026-07-15/);
  } finally {
    if (prev === undefined) delete process.env.VERCEL_ENV;
    else process.env.VERCEL_ENV = prev;
  }
});

test("Lisbon DST: winter 07:00 UTC is local 07; summer 07:00 UTC is local 08", () => {
  const winter = new Date("2026-01-15T07:00:00Z");
  const summer = new Date("2026-07-15T07:00:00Z");
  assert.equal(hourInTimezone(winter, "Europe/Lisbon"), 7);
  assert.equal(isOpsReportLocalHour(winter), true);
  assert.equal(hourInTimezone(summer, "Europe/Lisbon"), 8);
  assert.equal(isOpsReportLocalHour(summer), false);
  assert.equal(isOpsReportLocalHour(new Date("2026-07-15T06:00:00Z")), true);
});

test("shouldAttemptDailyOpsReport allows recovery hour only after failed/ambiguous", () => {
  const summer08 = new Date("2026-07-15T07:00:00Z"); // local 08 WEST
  assert.equal(shouldAttemptDailyOpsReport(summer08, null).attempt, false);

  const failed: DailyReportStateRecord = {
    state: "failed",
    updatedAt: "2026-07-15T06:05:00Z",
    env: "production",
    day: "2026-07-15",
  };
  const recovery = shouldAttemptDailyOpsReport(summer08, failed);
  assert.equal(recovery.attempt, true);
  if (recovery.attempt) assert.equal(recovery.mode, "recovery");

  const delivered: DailyReportStateRecord = {
    ...failed,
    state: "delivered",
  };
  assert.equal(shouldAttemptDailyOpsReport(summer08, delivered).attempt, false);

  const primary = shouldAttemptDailyOpsReport(
    new Date("2026-07-15T06:00:00Z"),
    null,
  );
  assert.equal(primary.attempt, true);
  if (primary.attempt) assert.equal(primary.mode, "primary");
});

test("canDeliverDailyOpsReport denies Preview and disabled notify", () => {
  assert.equal(
    canDeliverDailyOpsReport({
      VERCEL: "1",
      VERCEL_ENV: "preview",
      TOKEN_TELEGRAM: "tok",
    }),
    false,
  );
  assert.equal(
    canDeliverDailyOpsReport({
      VERCEL: "1",
      VERCEL_ENV: "production",
      TOKEN_TELEGRAM: "tok",
      TELEGRAM_NOTIFY_DISABLED: "1",
    }),
    false,
  );
  assert.equal(
    canDeliverDailyOpsReport({
      VERCEL: "1",
      VERCEL_ENV: "production",
      TOKEN_TELEGRAM: "tok",
    }),
    false,
  );
});

test("schedule limitation documents retry and activation block", () => {
  assert.match(OPS_REPORT_SCHEDULE_LIMITATION, /retry/i);
  assert.match(OPS_REPORT_SCHEDULE_LIMITATION, /activation remains blocked/i);
  assert.match(OPS_REPORT_SCHEDULE_LIMITATION, /exactly-once/i);
});
