/**
 * Staff schedule windows and conflict detection.
 * Duration is derived only from existing order fields / pricing_snapshot.
 * Missing duration → refuse (do not assume availability).
 *
 * Elapsed service duration ≠ billable person-hours:
 * - Massage: totalSessionMinutes / massage_minutes
 * - Cleaning v1: estimatedVisitMinutes (never billablePersonMinutes alone)
 * - Legacy cleaning: hours column = visit hours from pricing plan
 */

export type ScheduleOrderLike = {
  id: string;
  status: string;
  service: string;
  service_date: string | null;
  preferred_time: string | null;
  hours?: number | null;
  massage_minutes?: number | null;
  pricing_snapshot?: Record<string, unknown> | null;
  assigned_staff_id?: string | null;
};

export type TimeWindow = {
  startMs: number;
  endMs: number;
  orderId: string;
  staffId: string;
};

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
/** Match SQL c_max_minutes — refuse absurd / overflow-prone windows. */
export const OPS_MAX_DURATION_MINUTES = 24 * 60;

function isFinitePositiveNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function hasPersonHourSignals(snapshot: Record<string, unknown>): boolean {
  return (
    "billablePersonMinutes" in snapshot ||
    "billableHours" in snapshot ||
    "totalPersonMinutes" in snapshot
  );
}

/**
 * Convert IANA local civil time to UTC epoch ms (HAVENLY schedule uses Europe/Lisbon).
 * Handles DST by measuring the zone offset at the guessed instant and correcting once.
 * Returns null when the civil time does not round-trip (gap / ambiguity).
 */
export function zonedLocalToUtcMs(
  date: string,
  time: string,
  timeZone: string,
): number | null {
  if (!DATE_RE.test(date) || !TIME_RE.test(time)) return null;
  if (!timeZone.trim()) return null;
  const [y, mo, d] = date.split("-").map(Number);
  const [hh, mm] = time.split(":").map(Number);

  // Initial guess: treat components as UTC, then correct by observed zone offset.
  let guess = Date.UTC(y, mo - 1, d, hh, mm, 0, 0);
  for (let i = 0; i < 3; i += 1) {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    }).formatToParts(new Date(guess));
    const get = (type: string) =>
      Number(parts.find((p) => p.type === type)?.value ?? NaN);
    const zy = get("year");
    const zmo = get("month");
    const zd = get("day");
    const zh = get("hour");
    const zmin = get("minute");
    if ([zy, zmo, zd, zh, zmin].some((n) => Number.isNaN(n))) return null;
    const asUtc = Date.UTC(zy, zmo - 1, zd, zh, zmin, 0, 0);
    const desired = Date.UTC(y, mo - 1, d, hh, mm, 0, 0);
    const delta = desired - asUtc;
    if (delta === 0) {
      // Round-trip civil components must match the requested local wall time.
      if (zy !== y || zmo !== mo || zd !== d || zh !== hh || zmin !== mm) {
        return null;
      }
      // Autumn fold: if guess±1h formats to the same civil time, the wall time
      // is ambiguous — fail closed (matches SQL local_to_tstz).
      const sameCivil = (ms: number) => {
        const p = new Intl.DateTimeFormat("en-US", {
          timeZone,
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
          hour: "2-digit",
          minute: "2-digit",
          hourCycle: "h23",
        }).formatToParts(new Date(ms));
        const g = (type: string) =>
          Number(p.find((part) => part.type === type)?.value ?? NaN);
        return (
          g("year") === y &&
          g("month") === mo &&
          g("day") === d &&
          g("hour") === hh &&
          g("minute") === mm
        );
      };
      if (sameCivil(guess - 3600_000) || sameCivil(guess + 3600_000)) {
        return null;
      }
      return guess;
    }
    guess += delta;
  }
  return null;
}

/** Visit duration in minutes from known columns/snapshot only. */
export function resolveOrderDurationMinutes(
  order: ScheduleOrderLike,
): { ok: true; minutes: number } | { ok: false; error: string } {
  const snapshot = order.pricing_snapshot;
  const fail = {
    ok: false as const,
    error:
      "Нельзя проверить конфликт расписания: у заказа нет длительности визита (estimatedVisitMinutes / totalSessionMinutes / hours / massage_minutes)",
  };

  if (snapshot && hasPersonHourSignals(snapshot)) {
    const hasVisit =
      isFinitePositiveNumber(snapshot.estimatedVisitMinutes) ||
      isFinitePositiveNumber(snapshot.totalSessionMinutes);
    if (!hasVisit) return fail;
  }

  if (snapshot && isFinitePositiveNumber(snapshot.totalSessionMinutes)) {
    const minutes = Math.round(snapshot.totalSessionMinutes);
    if (minutes < 1 || minutes > OPS_MAX_DURATION_MINUTES) return fail;
    return { ok: true, minutes };
  }

  if (snapshot && isFinitePositiveNumber(snapshot.estimatedVisitMinutes)) {
    const minutes = Math.round(snapshot.estimatedVisitMinutes);
    if (minutes < 1 || minutes > OPS_MAX_DURATION_MINUTES) return fail;
    return { ok: true, minutes };
  }

  if (
    typeof order.massage_minutes === "number" &&
    Number.isFinite(order.massage_minutes) &&
    order.massage_minutes > 0
  ) {
    const minutes = Math.round(order.massage_minutes);
    if (minutes < 1 || minutes > OPS_MAX_DURATION_MINUTES) return fail;
    return { ok: true, minutes };
  }

  // Cleaning / legacy: `hours` is visit duration hours from pricing book.
  // Upper-bound hours before multiply; after round require 1..max (never 0).
  const maxHoursExclusive = (OPS_MAX_DURATION_MINUTES + 0.5) / 60;
  if (
    typeof order.hours === "number" &&
    Number.isFinite(order.hours) &&
    order.hours > 0
  ) {
    if (order.hours >= maxHoursExclusive) return fail;
    const minutes = Math.round(order.hours * 60);
    if (minutes < 1 || minutes > OPS_MAX_DURATION_MINUTES) return fail;
    return { ok: true, minutes };
  }

  if (
    snapshot &&
    !hasPersonHourSignals(snapshot) &&
    isFinitePositiveNumber(snapshot.hours)
  ) {
    const hours = Number(snapshot.hours);
    if (hours >= maxHoursExclusive) return fail;
    const minutes = Math.round(hours * 60);
    if (minutes < 1 || minutes > OPS_MAX_DURATION_MINUTES) return fail;
    return { ok: true, minutes };
  }

  return fail;
}

/** Active schedule peers that can block new assignments. */
export function isScheduleBlockingStatus(status: string): boolean {
  return status === "new" || status === "confirmed";
}

export function buildOrderWindow(
  order: ScheduleOrderLike,
  staffId: string,
  timeZone: string,
  overrideDate?: string,
  overrideTime?: string,
): { ok: true; window: TimeWindow } | { ok: false; error: string } {
  const date = overrideDate ?? order.service_date;
  const time = overrideTime ?? order.preferred_time;
  if (!date || !time) {
    return {
      ok: false,
      error: "Нельзя проверить конфликт: нет даты или времени заказа",
    };
  }
  const duration = resolveOrderDurationMinutes(order);
  if (!duration.ok) return duration;

  const startMs = zonedLocalToUtcMs(date, time, timeZone);
  if (startMs == null) {
    return { ok: false, error: "Некорректные дата/время для таймзоны" };
  }
  return {
    ok: true,
    window: {
      startMs,
      endMs: startMs + duration.minutes * 60_000,
      orderId: order.id,
      staffId,
    },
  };
}

export function windowsOverlap(a: TimeWindow, b: TimeWindow): boolean {
  return a.startMs < b.endMs && b.startMs < a.endMs;
}

/**
 * Returns conflicting order ids for the same staff overlapping the candidate window.
 * Caller must pass only blocking peers (typically new|confirmed with known duration).
 */
export function findStaffScheduleConflicts(
  candidate: TimeWindow,
  others: TimeWindow[],
): string[] {
  const hits: string[] = [];
  for (const other of others) {
    if (other.staffId !== candidate.staffId) continue;
    if (other.orderId === candidate.orderId) continue;
    if (windowsOverlap(candidate, other)) hits.push(other.orderId);
  }
  return hits;
}
