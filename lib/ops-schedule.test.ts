import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildOrderWindow,
  findStaffScheduleConflicts,
  resolveOrderDurationMinutes,
  windowsOverlap,
  zonedLocalToUtcMs,
} from "./ops-schedule";

test("resolveOrderDurationMinutes uses hours / massage / snapshot only", () => {
  assert.equal(resolveOrderDurationMinutes({
    id: "1",
    status: "new",
    service: "cleaning",
    service_date: "2026-07-01",
    preferred_time: "10:00",
    hours: 2,
  }).ok, true);
  assert.equal(
    (resolveOrderDurationMinutes({
      id: "1",
      status: "new",
      service: "cleaning",
      service_date: "2026-07-01",
      preferred_time: "10:00",
      hours: 2,
    }) as { ok: true; minutes: number }).minutes,
    120,
  );

  assert.equal(
    (resolveOrderDurationMinutes({
      id: "2",
      status: "new",
      service: "massage",
      service_date: "2026-07-01",
      preferred_time: "10:00",
      massage_minutes: 90,
    }) as { ok: true; minutes: number }).minutes,
    90,
  );

  assert.equal(
    (resolveOrderDurationMinutes({
      id: "3",
      status: "new",
      service: "massage",
      service_date: "2026-07-01",
      preferred_time: "10:00",
      pricing_snapshot: { totalSessionMinutes: 150 },
    }) as { ok: true; minutes: number }).minutes,
    150,
  );

  assert.equal(
    resolveOrderDurationMinutes({
      id: "4",
      status: "new",
      service: "repair",
      service_date: "2026-07-01",
      preferred_time: "10:00",
    }).ok,
    false,
  );
});

test("zonedLocalToUtcMs handles Europe/Lisbon standard and DST", () => {
  // 2026-01-15 winter (WET, UTC+0)
  const winter = zonedLocalToUtcMs("2026-01-15", "10:00", "Europe/Lisbon");
  assert.ok(winter != null);
  assert.equal(new Date(winter!).toISOString(), "2026-01-15T10:00:00.000Z");

  // 2026-07-15 summer (WEST, UTC+1)
  const summer = zonedLocalToUtcMs("2026-07-15", "10:00", "Europe/Lisbon");
  assert.ok(summer != null);
  assert.equal(new Date(summer!).toISOString(), "2026-07-15T09:00:00.000Z");
});

test("windowsOverlap detects double-booking", () => {
  const a = { startMs: 1000, endMs: 2000, orderId: "a", staffId: "s1" };
  const b = { startMs: 1500, endMs: 2500, orderId: "b", staffId: "s1" };
  const c = { startMs: 2000, endMs: 3000, orderId: "c", staffId: "s1" };
  assert.equal(windowsOverlap(a, b), true);
  assert.equal(windowsOverlap(a, c), false);
});

test("findStaffScheduleConflicts ignores other staff and same order", () => {
  const candidate = {
    startMs: 0,
    endMs: 3600_000,
    orderId: "ord-1",
    staffId: "staff-a",
  };
  const hits = findStaffScheduleConflicts(candidate, [
    { ...candidate, orderId: "ord-1" },
    {
      startMs: 1800_000,
      endMs: 5400_000,
      orderId: "ord-2",
      staffId: "staff-a",
    },
    {
      startMs: 1800_000,
      endMs: 5400_000,
      orderId: "ord-3",
      staffId: "staff-b",
    },
  ]);
  assert.deepEqual(hits, ["ord-2"]);
});

test("buildOrderWindow refuses missing schedule or duration", () => {
  const missingDuration = buildOrderWindow(
    {
      id: "x",
      status: "new",
      service: "repair",
      service_date: "2026-07-01",
      preferred_time: "10:00",
    },
    "staff",
    "Europe/Lisbon",
  );
  assert.equal(missingDuration.ok, false);

  const missingTime = buildOrderWindow(
    {
      id: "y",
      status: "new",
      service: "cleaning",
      service_date: "2026-07-01",
      preferred_time: null,
      hours: 2,
    },
    "staff",
    "Europe/Lisbon",
  );
  assert.equal(missingTime.ok, false);
});
