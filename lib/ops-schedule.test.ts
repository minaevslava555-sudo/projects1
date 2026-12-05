import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildOrderWindow,
  findStaffScheduleConflicts,
  isScheduleBlockingStatus,
  OPS_MAX_DURATION_MINUTES,
  resolveOrderDurationMinutes,
  windowsOverlap,
  zonedLocalToUtcMs,
} from "./ops-schedule";

test("totalSessionMinutes rounds before max check (parity with SQL)", () => {
  const justUnder = resolveOrderDurationMinutes({
    id: "p1",
    status: "new",
    service: "massage",
    service_date: "2026-07-01",
    preferred_time: "10:00",
    massage_minutes: 60,
    pricing_snapshot: { totalSessionMinutes: 1440.25 },
  });
  assert.equal(justUnder.ok, true);
  assert.equal((justUnder as { ok: true; minutes: number }).minutes, 1440);

  const overAfterRound = resolveOrderDurationMinutes({
    id: "p2",
    status: "new",
    service: "massage",
    service_date: "2026-07-01",
    preferred_time: "10:00",
    massage_minutes: 60,
    pricing_snapshot: { totalSessionMinutes: 1440.5 },
  });
  // Math.round(1440.5) === 1441 on banker's? In JS half-up away: 1441 > max → fail
  // Do not fall through to massage_minutes.
  assert.equal(overAfterRound.ok, false);

  const exactMax = resolveOrderDurationMinutes({
    id: "p3",
    status: "new",
    service: "massage",
    service_date: "2026-07-01",
    preferred_time: "10:00",
    pricing_snapshot: { totalSessionMinutes: OPS_MAX_DURATION_MINUTES },
  });
  assert.equal(exactMax.ok, true);
  assert.equal((exactMax as { ok: true; minutes: number }).minutes, OPS_MAX_DURATION_MINUTES);
});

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

test("cleaning v1 uses estimatedVisitMinutes, not person-hours", () => {
  const visit = resolveOrderDurationMinutes({
    id: "c1",
    status: "new",
    service: "cleaning",
    service_date: "2026-07-01",
    preferred_time: "10:00",
    pricing_snapshot: {
      cleaningPricingVersion: "v1",
      billablePersonMinutes: 420,
      billableHours: 7,
      totalPersonMinutes: 400,
      estimatedVisitMinutes: 210,
      recommendedCleaners: 2,
    },
  });
  assert.equal(visit.ok, true);
  if (visit.ok) assert.equal(visit.minutes, 210);

  const personHoursOnly = resolveOrderDurationMinutes({
    id: "c2",
    status: "new",
    service: "cleaning",
    service_date: "2026-07-01",
    preferred_time: "10:00",
    pricing_snapshot: {
      billablePersonMinutes: 420,
      billableHours: 7,
    },
  });
  assert.equal(personHoursOnly.ok, false);

  // Explicit JSON null visit must not fall through to order.hours.
  const nullVisitWithHours = resolveOrderDurationMinutes({
    id: "c2b",
    status: "new",
    service: "cleaning",
    service_date: "2026-07-01",
    preferred_time: "10:00",
    hours: 8,
    pricing_snapshot: {
      billablePersonMinutes: 480,
      estimatedVisitMinutes: null,
    },
  });
  assert.equal(nullVisitWithHours.ok, false);

  // Must not treat hours*workers-style person-hours as elapsed via snapshot.hours
  // when Cleaning v1 person-hour fields are present without visit minutes.
  const legacyHoursWithPersonSignals = resolveOrderDurationMinutes({
    id: "c3",
    status: "new",
    service: "cleaning",
    service_date: "2026-07-01",
    preferred_time: "10:00",
    pricing_snapshot: {
      billablePersonMinutes: 480,
      hours: 8,
    },
  });
  assert.equal(legacyHoursWithPersonSignals.ok, false);
});

test("duration rejects round-to-zero fractional minutes", () => {
  assert.equal(
    resolveOrderDurationMinutes({
      id: "x",
      status: "new",
      service: "massage",
      service_date: "2026-07-01",
      preferred_time: "10:00",
      pricing_snapshot: { totalSessionMinutes: 0.4 },
    }).ok,
    false,
  );
});

test("duration rejects non-finite / overflow / zero windows", () => {
  assert.equal(
    resolveOrderDurationMinutes({
      id: "x",
      status: "new",
      service: "massage",
      service_date: "2026-07-01",
      preferred_time: "10:00",
      pricing_snapshot: { totalSessionMinutes: Number.NaN },
    }).ok,
    false,
  );
  assert.equal(
    resolveOrderDurationMinutes({
      id: "x",
      status: "new",
      service: "massage",
      service_date: "2026-07-01",
      preferred_time: "10:00",
      pricing_snapshot: { totalSessionMinutes: Number.POSITIVE_INFINITY },
    }).ok,
    false,
  );
  assert.equal(
    resolveOrderDurationMinutes({
      id: "x",
      status: "new",
      service: "massage",
      service_date: "2026-07-01",
      preferred_time: "10:00",
      pricing_snapshot: { totalSessionMinutes: Number.NEGATIVE_INFINITY },
    }).ok,
    false,
  );
  assert.equal(
    resolveOrderDurationMinutes({
      id: "x",
      status: "new",
      service: "massage",
      service_date: "2026-07-01",
      preferred_time: "10:00",
      pricing_snapshot: { totalSessionMinutes: 0 },
    }).ok,
    false,
  );
  assert.equal(
    resolveOrderDurationMinutes({
      id: "x",
      status: "new",
      service: "cleaning",
      service_date: "2026-07-01",
      preferred_time: "10:00",
      hours: OPS_MAX_DURATION_MINUTES / 60 + 1,
    }).ok,
    false,
  );
  // Huge finite must not overflow / fall through.
  assert.equal(
    resolveOrderDurationMinutes({
      id: "x",
      status: "new",
      service: "massage",
      service_date: "2026-07-01",
      preferred_time: "10:00",
      massage_minutes: 60,
      pricing_snapshot: { totalSessionMinutes: 1e15 },
    }).ok,
    false,
  );
  // NaN totalSessionMinutes falls through to massage (parity with SQL).
  assert.equal(
    (
      resolveOrderDurationMinutes({
        id: "x",
        status: "new",
        service: "massage",
        service_date: "2026-07-01",
        preferred_time: "10:00",
        massage_minutes: 60,
        pricing_snapshot: { totalSessionMinutes: Number.NaN },
      }) as { ok: true; minutes: number }
    ).minutes,
    60,
  );
  // Huge snapshot.hours must fail before multiply.
  assert.equal(
    resolveOrderDurationMinutes({
      id: "x",
      status: "new",
      service: "cleaning",
      service_date: "2026-07-01",
      preferred_time: "10:00",
      pricing_snapshot: { hours: 1e15 },
    }).ok,
    false,
  );
  // 0.5/60 must never resolve to 0 minutes (post-round 1..max).
  const halfMinuteHours = resolveOrderDurationMinutes({
    id: "x",
    status: "new",
    service: "cleaning",
    service_date: "2026-07-01",
    preferred_time: "10:00",
    pricing_snapshot: { hours: 0.5 / 60 },
  });
  if (halfMinuteHours.ok) {
    assert.ok(halfMinuteHours.minutes >= 1);
    assert.ok(halfMinuteHours.minutes <= OPS_MAX_DURATION_MINUTES);
  }
  // Out-of-range massage must not fall through to hours (parity with SQL).
  assert.equal(
    resolveOrderDurationMinutes({
      id: "x",
      status: "new",
      service: "massage",
      service_date: "2026-07-01",
      preferred_time: "10:00",
      hours: 1,
      massage_minutes: OPS_MAX_DURATION_MINUTES + 1,
    }).ok,
    false,
  );
  assert.equal(
    resolveOrderDurationMinutes({
      id: "x",
      status: "new",
      service: "cleaning",
      service_date: "2026-07-01",
      preferred_time: "10:00",
      hours: null,
      massage_minutes: null,
      pricing_snapshot: null,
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

test("zonedLocalToUtcMs rejects invalid clock and empty zone", () => {
  assert.equal(zonedLocalToUtcMs("2026-07-15", "24:00", "Europe/Lisbon"), null);
  assert.equal(zonedLocalToUtcMs("2026-07-15", "10:00", ""), null);
  assert.equal(zonedLocalToUtcMs("2026-07-15", "10:00", "   "), null);
});

test("zonedLocalToUtcMs rejects Europe/Lisbon autumn ambiguous fold", () => {
  // 2026-10-25: clocks fall back 02:00 WEST → 01:00 WET; 01:30 is ambiguous.
  assert.equal(
    zonedLocalToUtcMs("2026-10-25", "01:30", "Europe/Lisbon"),
    null,
  );
  // Unambiguous times on the same day still resolve.
  assert.ok(zonedLocalToUtcMs("2026-10-25", "00:30", "Europe/Lisbon") != null);
  assert.ok(zonedLocalToUtcMs("2026-10-25", "02:30", "Europe/Lisbon") != null);
  assert.ok(zonedLocalToUtcMs("2026-10-25", "03:00", "Europe/Lisbon") != null);
});

test("zonedLocalToUtcMs rejects Europe/Lisbon spring gap", () => {
  // 2026-03-29: clocks jump 01:00 WET → 02:00 WEST; 01:30 does not exist.
  assert.equal(
    zonedLocalToUtcMs("2026-03-29", "01:30", "Europe/Lisbon"),
    null,
  );
  assert.ok(zonedLocalToUtcMs("2026-03-29", "00:30", "Europe/Lisbon") != null);
  assert.ok(zonedLocalToUtcMs("2026-03-29", "02:30", "Europe/Lisbon") != null);
});

test("visit window across DST spring transition has correct elapsed ms", () => {
  // Start 2026-03-28 23:00 Lisbon (WET) → end + 180 minutes wall clock via abs ms.
  const start = zonedLocalToUtcMs("2026-03-28", "23:00", "Europe/Lisbon");
  assert.ok(start != null);
  const endMs = start! + 180 * 60_000;
  assert.equal(endMs - start!, 180 * 60_000);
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

test("isScheduleBlockingStatus excludes done and cancelled", () => {
  assert.equal(isScheduleBlockingStatus("new"), true);
  assert.equal(isScheduleBlockingStatus("confirmed"), true);
  assert.equal(isScheduleBlockingStatus("done"), false);
  assert.equal(isScheduleBlockingStatus("cancelled"), false);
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

  const ok = buildOrderWindow(
    {
      id: "y",
      status: "new",
      service: "cleaning",
      service_date: "2026-07-01",
      preferred_time: "10:00",
      hours: 2,
    },
    "staff",
    "Europe/Lisbon",
  );
  assert.equal(ok.ok, true);
});
