/**
 * Staff schedule windows and conflict detection.
 * Duration is derived only from existing order fields / pricing_snapshot.
 * Missing duration → refuse (do not assume availability).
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

/**
 * Convert Europe/Lisbon (or other IANA) local civil time to UTC epoch ms.
 * Handles DST by measuring the zone offset at the guessed instant and correcting once.
 */
export function zonedLocalToUtcMs(
  date: string,
  time: string,
  timeZone: string,
): number | null {
  if (!DATE_RE.test(date) || !TIME_RE.test(time)) return null;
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
    if (delta === 0) return guess;
    guess += delta;
  }
  return guess;
}

/** Visit duration in minutes from known columns/snapshot only. */
export function resolveOrderDurationMinutes(
  order: ScheduleOrderLike,
): { ok: true; minutes: number } | { ok: false; error: string } {
  const snapshot = order.pricing_snapshot;
  if (
    snapshot &&
    typeof snapshot.totalSessionMinutes === "number" &&
    Number.isFinite(snapshot.totalSessionMinutes) &&
    snapshot.totalSessionMinutes > 0
  ) {
    return { ok: true, minutes: Math.round(snapshot.totalSessionMinutes) };
  }

  if (
    typeof order.massage_minutes === "number" &&
    Number.isFinite(order.massage_minutes) &&
    order.massage_minutes > 0
  ) {
    return { ok: true, minutes: Math.round(order.massage_minutes) };
  }

  // Cleaning / legacy: `hours` is visit duration hours from pricing book.
  if (
    typeof order.hours === "number" &&
    Number.isFinite(order.hours) &&
    order.hours > 0
  ) {
    return { ok: true, minutes: Math.round(order.hours * 60) };
  }

  if (
    snapshot &&
    typeof snapshot.hours === "number" &&
    Number.isFinite(snapshot.hours) &&
    snapshot.hours > 0
  ) {
    return { ok: true, minutes: Math.round(Number(snapshot.hours) * 60) };
  }

  return {
    ok: false,
    error:
      "Нельзя проверить конфликт расписания: у заказа нет длительности (hours / massage_minutes / pricing_snapshot)",
  };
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
 * Cancelled orders must be excluded by the caller before passing `others`.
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
