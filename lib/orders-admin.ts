import { randomUUID } from "crypto";
import {
  assertSupabaseServiceKey,
  getSupabaseServer,
  supabaseEnv,
} from "@/lib/supabase/server";
import {
  addCalendarDays,
  dateInTimezone,
  getActiveOpsSettings,
  OPS_BUSINESS_TIMEZONE,
} from "@/lib/ops-settings";
import {
  assertOrderMutableForOps,
  canTransitionOrderStatus,
  type OrderStatus,
} from "@/lib/order-status-fsm";
import {
  buildOrderWindow,
  findStaffScheduleConflicts,
  isScheduleBlockingStatus,
  type ScheduleOrderLike,
  type TimeWindow,
} from "@/lib/ops-schedule";

export type { OrderStatus };

export type OpsOrderRow = {
  id: string;
  order_ref: string | null;
  name: string;
  phone: string;
  service: string;
  price_euro: number | null;
  pricing_mode: string;
  quote_euro: number | null;
  service_date: string | null;
  preferred_time: string | null;
  street_address: string | null;
  city: string | null;
  apartment_floor: string | null;
  status: OrderStatus;
  problem_description: string | null;
  details: string | null;
  internal_notes: string | null;
  assigned_staff_id: string | null;
  telegram_notified_at: string | null;
  confirmed_at: string | null;
  created_at: string;
  hours: number | null;
  massage_minutes: number | null;
  pricing_snapshot: Record<string, unknown> | null;
};

export type OrderListFilter =
  | "new"
  | "all"
  | "today"
  | "tomorrow"
  | "pending"
  | "history";

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** undefined = omit (use current); null = explicit snapshot null for OCC. */
export function expectedOrCurrent<T>(
  provided: T | undefined,
  current: T,
): T {
  return provided === undefined ? current : provided;
}

/** Canonical quote: match PostgreSQL round(numeric, 2) half-away-from-zero. */
export function normalizeQuoteEuro(value: number): number | null {
  if (!Number.isFinite(value) || value <= 0 || value > 1_000_000) return null;
  // String exponent path avoids binary float traps (e.g. 1.005 → 1.01).
  const rounded = Math.round(Number(`${value}e2`)) / 100;
  if (!Number.isFinite(rounded) || rounded <= 0 || rounded > 1_000_000) {
    return null;
  }
  return rounded;
}

const SELECT_COLS =
  "id, order_ref, name, phone, service, price_euro, pricing_mode, quote_euro, service_date, preferred_time, street_address, city, apartment_floor, status, problem_description, details, internal_notes, assigned_staff_id, telegram_notified_at, confirmed_at, created_at, hours, massage_minutes, pricing_snapshot";

function mapRow(raw: Record<string, unknown>): OpsOrderRow {
  return {
    id: String(raw.id),
    order_ref: (raw.order_ref as string) ?? null,
    name: String(raw.name ?? ""),
    phone: String(raw.phone ?? ""),
    service: String(raw.service ?? ""),
    price_euro: raw.price_euro == null ? null : Number(raw.price_euro),
    pricing_mode: String(raw.pricing_mode ?? "fixed"),
    quote_euro: raw.quote_euro == null ? null : Number(raw.quote_euro),
    service_date: (raw.service_date as string) ?? null,
    preferred_time: (raw.preferred_time as string) ?? null,
    street_address: (raw.street_address as string) ?? null,
    city: (raw.city as string) ?? null,
    apartment_floor: (raw.apartment_floor as string) ?? null,
    status: raw.status as OrderStatus,
    problem_description: (raw.problem_description as string) ?? null,
    details: (raw.details as string) ?? null,
    internal_notes: (raw.internal_notes as string) ?? null,
    assigned_staff_id: (raw.assigned_staff_id as string) ?? null,
    telegram_notified_at: (raw.telegram_notified_at as string) ?? null,
    confirmed_at: (raw.confirmed_at as string) ?? null,
    created_at: String(raw.created_at ?? ""),
    hours: raw.hours == null ? null : Number(raw.hours),
    massage_minutes:
      raw.massage_minutes == null ? null : Number(raw.massage_minutes),
    pricing_snapshot:
      raw.pricing_snapshot && typeof raw.pricing_snapshot === "object"
        ? (raw.pricing_snapshot as Record<string, unknown>)
        : null,
  };
}

function mapRpcOrder(data: unknown): OpsOrderRow {
  if (!data || typeof data !== "object") {
    throw new Error("Пустой ответ RPC");
  }
  return mapRow(data as Record<string, unknown>);
}

function rpcErrorMessage(error: { message?: string } | null, fallback: string): string {
  const message = error?.message || fallback;
  if (/illegal transition/i.test(message)) return "Недопустимый переход статуса";
  if (/stale/i.test(message)) return "Заказ изменился. Обновите карточку.";
  if (/not mutable/i.test(message)) return "Заказ нельзя изменять";
  if (/order not found/i.test(message)) return "Заказ не найден";
  if (/staff not found/i.test(message)) return "Специалист не найден";
  if (/staff schedule conflict/i.test(message)) {
    return "Конфликт расписания специалиста";
  }
  if (/duration unknown/i.test(message)) {
    return "Нельзя проверить конфликт: у заказа нет длительности";
  }
  if (/schedule incomplete|invalid schedule/i.test(message)) {
    return "Некорректные дата/время для проверки расписания";
  }
  return message;
}

export async function recordOrderEvent(input: {
  orderId: string;
  eventType:
    | "status_change"
    | "reschedule"
    | "assign"
    | "unassign"
    | "quote_set"
    | "note"
    | "notify_client"
    | "telegram_notified";
  actorTelegramId?: string | null;
  actorLabel?: string | null;
  payload?: Record<string, unknown>;
  dedupeKey?: string | null;
}): Promise<void> {
  assertSupabaseServiceKey();
  const supabase = getSupabaseServer();
  const { error } = await supabase.from("projects1_order_events").insert({
    order_id: input.orderId,
    event_type: input.eventType,
    actor_telegram_id: input.actorTelegramId ?? null,
    actor_label: input.actorLabel ?? null,
    payload: input.payload ?? {},
    dedupe_key: input.dedupeKey ?? null,
  });
  if (error && !/duplicate|unique/i.test(error.message)) {
    throw new Error(error.message || "Не удалось записать событие");
  }
}

export async function markOrderTelegramNotified(orderId: string): Promise<void> {
  if (!supabaseEnv()) return;
  assertSupabaseServiceKey();
  const supabase = getSupabaseServer();
  const { error } = await supabase.rpc("projects1_ops_mark_telegram_notified", {
    p_order_id: orderId,
  });
  if (error) {
    throw new Error(error.message || "Не удалось отметить уведомление");
  }
}

/** Audit-only client notify via DEFINER RPC (no forged ops event types / keys). */
export async function recordClientNotifyEvent(input: {
  orderId: string;
  actorTelegramId?: string | null;
  payload?: Record<string, unknown>;
}): Promise<void> {
  assertSupabaseServiceKey();
  const supabase = getSupabaseServer();
  const { error } = await supabase.rpc("projects1_ops_record_client_notify", {
    p_order_id: input.orderId,
    p_actor_telegram_id: input.actorTelegramId ?? null,
    p_payload: input.payload ?? {},
  });
  if (error) {
    throw new Error(error.message || "Не удалось записать notify_client");
  }
}

export async function listOpsOrders(
  filter: OrderListFilter,
  limit = 15,
): Promise<OpsOrderRow[]> {
  assertSupabaseServiceKey();
  const supabase = getSupabaseServer();
  const today = dateInTimezone(new Date(), OPS_BUSINESS_TIMEZONE);
  const tomorrow = addCalendarDays(today, 1);

  let query = supabase
    .from("projects1_orders")
    .select(SELECT_COLS)
    .order("created_at", { ascending: false })
    .limit(limit);

  switch (filter) {
    case "new":
    case "pending":
      query = query.eq("status", "new");
      break;
    case "today":
      query = query.eq("service_date", today).neq("status", "cancelled");
      break;
    case "tomorrow":
      query = query.eq("service_date", tomorrow).neq("status", "cancelled");
      break;
    case "history":
      query = query.in("status", ["done", "cancelled"]);
      break;
    case "all":
    default:
      break;
  }

  const { data, error } = await query;
  if (error) throw new Error(error.message || "Не удалось загрузить заказы");
  return (data ?? []).map((row) => mapRow(row as Record<string, unknown>));
}

export async function getOpsOrderById(orderId: string): Promise<OpsOrderRow | null> {
  assertSupabaseServiceKey();
  const supabase = getSupabaseServer();
  const { data, error } = await supabase
    .from("projects1_orders")
    .select(SELECT_COLS)
    .eq("id", orderId)
    .maybeSingle();
  if (error) throw new Error(error.message || "Не удалось загрузить заказ");
  if (!data) return null;
  return mapRow(data as Record<string, unknown>);
}

export async function getOpsOrderByRef(orderRef: string): Promise<OpsOrderRow | null> {
  assertSupabaseServiceKey();
  const supabase = getSupabaseServer();
  const { data, error } = await supabase
    .from("projects1_orders")
    .select(SELECT_COLS)
    .eq("order_ref", orderRef)
    .maybeSingle();
  if (error) throw new Error(error.message || "Не удалось загрузить заказ");
  if (!data) return null;
  return mapRow(data as Record<string, unknown>);
}

function toScheduleLike(order: OpsOrderRow): ScheduleOrderLike {
  return {
    id: order.id,
    status: order.status,
    service: order.service,
    service_date: order.service_date,
    preferred_time: order.preferred_time,
    hours: order.hours,
    massage_minutes: order.massage_minutes,
    pricing_snapshot: order.pricing_snapshot,
    assigned_staff_id: order.assigned_staff_id,
  };
}

async function loadActiveStaffWindows(
  staffId: string,
  timeZone: string,
  excludeOrderId?: string,
): Promise<TimeWindow[]> {
  assertSupabaseServiceKey();
  const supabase = getSupabaseServer();
  const { data, error } = await supabase
    .from("projects1_orders")
    .select(SELECT_COLS)
    .eq("assigned_staff_id", staffId)
    .in("status", ["new", "confirmed"]);
  if (error) throw new Error(error.message || "Не удалось проверить расписание");

  const windows: TimeWindow[] = [];
  for (const row of data ?? []) {
    const order = mapRow(row as Record<string, unknown>);
    if (excludeOrderId && order.id === excludeOrderId) continue;
    const built = buildOrderWindow(toScheduleLike(order), staffId, timeZone);
    // Active peers with unknown schedule/duration → fail closed (matches DB).
    if (!built.ok) {
      throw new Error(
        `Конфликт нельзя проверить: заказ ${order.order_ref || order.id} без длительности или расписания`,
      );
    }
    windows.push(built.window);
  }

  // Also include multi-staff assignment rows (lead/specialist/assistant).
  const { data: assigns, error: assignError } = await supabase
    .from("projects1_order_assignments")
    .select("order_id, staff_id")
    .eq("staff_id", staffId);
  if (assignError) throw new Error(assignError.message || "Не удалось проверить назначения");

  for (const assign of assigns ?? []) {
    const orderId = String((assign as { order_id: string }).order_id);
    if (excludeOrderId && orderId === excludeOrderId) continue;
    if (windows.some((w) => w.orderId === orderId)) continue;
    const order = await getOpsOrderById(orderId);
    if (!order || !isScheduleBlockingStatus(order.status)) continue;
    const built = buildOrderWindow(toScheduleLike(order), staffId, timeZone);
    if (!built.ok) {
      throw new Error(
        `Конфликт нельзя проверить: заказ ${order.order_ref || order.id} без длительности или расписания`,
      );
    }
    windows.push(built.window);
  }

  return windows;
}

export async function assertNoStaffConflict(input: {
  order: OpsOrderRow;
  staffId: string;
  serviceDate?: string;
  preferredTime?: string;
}): Promise<void> {
  const candidate = buildOrderWindow(
    toScheduleLike(input.order),
    input.staffId,
    OPS_BUSINESS_TIMEZONE,
    input.serviceDate,
    input.preferredTime,
  );
  if (!candidate.ok) throw new Error(candidate.error);

  const others = await loadActiveStaffWindows(
    input.staffId,
    OPS_BUSINESS_TIMEZONE,
    input.order.id,
  );
  const hits = findStaffScheduleConflicts(candidate.window, others);
  if (hits.length) {
    throw new Error(
      `Конфликт расписания специалиста с заказом(ами): ${hits.map((id) => id.slice(0, 8)).join(", ")}`,
    );
  }
}

export async function updateOrderStatus(
  orderId: string,
  status: OrderStatus,
  actorTelegramId: string,
  options?: { dedupeKey?: string; expectedStatus?: OrderStatus },
): Promise<OpsOrderRow> {
  assertSupabaseServiceKey();
  const existing = await getOpsOrderById(orderId);
  if (!existing) throw new Error("Заказ не найден");

  const hasDedupeKey = Boolean(options?.dedupeKey);
  const expected = expectedOrCurrent(options?.expectedStatus, existing.status);
  // Final reconcile is in RPC — do not reject retries on live FSM alone.
  if (!hasDedupeKey) {
    const transition = canTransitionOrderStatus(expected, status);
    if (!transition.ok) throw new Error(transition.error);
  }

  const dedupeKey = options?.dedupeKey ?? newOpsDedupeKey("status");

  const supabase = getSupabaseServer();
  const { data, error } = await supabase.rpc("projects1_ops_transition_status", {
    p_order_id: orderId,
    p_expected_status: expected,
    p_new_status: status,
    p_actor_telegram_id: actorTelegramId,
    p_dedupe_key: dedupeKey,
  });
  if (error) throw new Error(rpcErrorMessage(error, "Не удалось обновить статус"));
  return mapRpcOrder(data);
}

export async function rescheduleOrder(
  orderId: string,
  serviceDate: string,
  preferredTime: string,
  actorTelegramId: string,
  options?: {
    dedupeKey?: string;
    expectedStatus?: OrderStatus;
    expectedServiceDate?: string | null;
    expectedPreferredTime?: string | null;
  },
): Promise<OpsOrderRow> {
  if (!DATE_RE.test(serviceDate)) throw new Error("Некорректная дата");
  if (!TIME_RE.test(preferredTime)) throw new Error("Некорректное время");

  const settings = await getActiveOpsSettings();
  const existing = await getOpsOrderById(orderId);
  if (!existing) throw new Error("Заказ не найден");

  const hasDedupeKey = Boolean(options?.dedupeKey);
  // Working hours for NEW keys are authoritative inside RPC after dedupe miss.
  // Wrapper UX check is best-effort only when no client key was supplied yet.
  if (!hasDedupeKey) {
    const { start, end } = settings.workingHours;
    if (preferredTime < start || preferredTime > end) {
      throw new Error(`Время вне рабочих часов ${start}–${end}`);
    }
    assertOrderMutableForOps(existing.status);
  }

  const expectedStatus = expectedOrCurrent(
    options?.expectedStatus,
    existing.status,
  );
  const expectedDate = expectedOrCurrent(
    options?.expectedServiceDate,
    existing.service_date,
  );
  const expectedTime = expectedOrCurrent(
    options?.expectedPreferredTime,
    existing.preferred_time,
  );

  const supabase = getSupabaseServer();
  if (!hasDedupeKey) {
    const staffIds = new Set<string>();
    if (existing.assigned_staff_id) staffIds.add(existing.assigned_staff_id);
    const { data: assigns } = await supabase
      .from("projects1_order_assignments")
      .select("staff_id")
      .eq("order_id", orderId);
    for (const row of assigns ?? []) {
      if ((row as { staff_id?: string }).staff_id) {
        staffIds.add(String((row as { staff_id: string }).staff_id));
      }
    }
    for (const staffId of staffIds) {
      await assertNoStaffConflict({
        order: existing,
        staffId,
        serviceDate,
        preferredTime,
      });
    }
  }

  const dedupeKey = options?.dedupeKey ?? newOpsDedupeKey("reschedule");

  const { data, error } = await supabase.rpc("projects1_ops_reschedule", {
    p_order_id: orderId,
    p_expected_status: expectedStatus,
    p_expected_date: expectedDate,
    p_expected_time: expectedTime,
    p_new_date: serviceDate,
    p_new_time: preferredTime,
    p_actor_telegram_id: actorTelegramId,
    p_dedupe_key: dedupeKey,
    p_timezone: OPS_BUSINESS_TIMEZONE,
  });
  if (error) throw new Error(rpcErrorMessage(error, "Не удалось перенести заказ"));
  return mapRpcOrder(data);
}

export async function setOrderQuote(
  orderId: string,
  quoteEuro: number,
  actorTelegramId: string,
  options?: {
    dedupeKey?: string;
    expectedStatus?: OrderStatus;
    expectedQuoteEuro?: number | null;
  },
): Promise<OpsOrderRow> {
  const normalized = normalizeQuoteEuro(quoteEuro);
  if (normalized == null) {
    throw new Error("Некорректная сумма quote");
  }
  const existing = await getOpsOrderById(orderId);
  if (!existing) throw new Error("Заказ не найден");

  const hasDedupeKey = Boolean(options?.dedupeKey);
  if (!hasDedupeKey) {
    assertOrderMutableForOps(existing.status);
  }

  const dedupeKey = options?.dedupeKey ?? newOpsDedupeKey("quote");

  const supabase = getSupabaseServer();
  const { data, error } = await supabase.rpc("projects1_ops_set_quote", {
    p_order_id: orderId,
    p_expected_status: expectedOrCurrent(
      options?.expectedStatus,
      existing.status,
    ),
    p_expected_quote: expectedOrCurrent(
      options?.expectedQuoteEuro,
      existing.quote_euro,
    ),
    p_new_quote: normalized,
    p_actor_telegram_id: actorTelegramId,
    p_dedupe_key: dedupeKey,
  });
  if (error) throw new Error(rpcErrorMessage(error, "Не удалось сохранить quote"));
  return mapRpcOrder(data);
}

export async function assignOrderStaff(
  orderId: string,
  staffId: string,
  actorTelegramId: string,
  options?: {
    dedupeKey?: string;
    expectedStatus?: OrderStatus;
    expectedAssignedStaffId?: string | null;
    expectedServiceDate?: string | null;
    expectedPreferredTime?: string | null;
  },
): Promise<OpsOrderRow> {
  const existing = await getOpsOrderById(orderId);
  if (!existing) throw new Error("Заказ не найден");

  const hasDedupeKey = Boolean(options?.dedupeKey);
  let scheduledAt: string | null = null;
  if (!hasDedupeKey) {
    assertOrderMutableForOps(existing.status);
    // UX pre-check only — authoritative conflict detection is inside the RPC.
    await assertNoStaffConflict({ order: existing, staffId });
    const window = buildOrderWindow(
      toScheduleLike(existing),
      staffId,
      OPS_BUSINESS_TIMEZONE,
    );
    if (!window.ok) throw new Error(window.error);
    scheduledAt = new Date(window.window.startMs).toISOString();
  }

  const dedupeKey = options?.dedupeKey ?? newOpsDedupeKey("assign");

  const supabase = getSupabaseServer();
  const { data, error } = await supabase.rpc("projects1_ops_assign_staff", {
    p_order_id: orderId,
    p_staff_id: staffId,
    p_expected_status: expectedOrCurrent(
      options?.expectedStatus,
      existing.status,
    ),
    p_expected_assigned: expectedOrCurrent(
      options?.expectedAssignedStaffId,
      existing.assigned_staff_id,
    ),
    p_actor_telegram_id: actorTelegramId,
    p_dedupe_key: dedupeKey,
    p_scheduled_at: scheduledAt,
    p_timezone: OPS_BUSINESS_TIMEZONE,
    p_expected_date: expectedOrCurrent(
      options?.expectedServiceDate,
      existing.service_date,
    ),
    p_expected_time: expectedOrCurrent(
      options?.expectedPreferredTime,
      existing.preferred_time,
    ),
  });
  if (error) throw new Error(rpcErrorMessage(error, "Не удалось назначить"));
  return mapRpcOrder(data);
}

export function newOpsDedupeKey(prefix: string): string {
  return `${prefix}:${randomUUID()}`;
}

export function formatOrderBrief(order: OpsOrderRow): string {
  const ref = order.order_ref || order.id.slice(0, 8);
  const when = [order.service_date, order.preferred_time].filter(Boolean).join(" ");
  return `#${ref} · ${order.service} · ${order.status}${when ? ` · ${when}` : ""} · ${order.name}`;
}

export function formatOrderDetail(order: OpsOrderRow): string {
  const lines = [
    `🔖 ${order.order_ref || order.id}`,
    `Статус: ${order.status}`,
    `Услуга: ${order.service}`,
    `Клиент: ${order.name}`,
    `Телефон: ${order.phone}`,
  ];
  if (order.service_date) lines.push(`Дата: ${order.service_date}`);
  if (order.preferred_time) lines.push(`Время: ${order.preferred_time}`);
  if (order.city || order.street_address) {
    lines.push(
      `Адрес: ${[order.street_address, order.apartment_floor, order.city].filter(Boolean).join(", ")}`,
    );
  }
  if (order.pricing_mode === "quote") {
    lines.push(
      order.quote_euro != null
        ? `Quote: ${order.quote_euro} EUR`
        : "Quote: ожидает оценки",
    );
  } else if (order.price_euro != null) {
    lines.push(`Сумма: ${order.price_euro} EUR`);
  }
  if (order.problem_description) lines.push(`Проблема: ${order.problem_description}`);
  if (order.internal_notes) lines.push(`Заметки: ${order.internal_notes}`);
  if (order.assigned_staff_id) lines.push(`Staff: ${order.assigned_staff_id}`);
  return lines.join("\n");
}
