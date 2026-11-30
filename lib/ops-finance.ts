import { assertSupabaseServiceKey, getSupabaseServer } from "@/lib/supabase/server";
import {
  addCalendarDays,
  dateInTimezone,
  getActiveOpsSettings,
} from "@/lib/ops-settings";

/**
 * Financial metric definitions (no payment ledger exists):
 * - estimatedOrderValueEuro: new orders with a known fixed/quote amount (pipeline)
 * - confirmedBookedValueEuro: confirmed orders' booked amounts (NOT received cash)
 * - completedServiceValueEuro: done orders' booked amounts (NOT received cash)
 * - cancelledOrderValueEuro: cancelled orders' amounts (excluded from booked/completed)
 * - actualReceivedPaymentsEuro: always null — payments are not tracked
 */

export type FinanceSummary = {
  fromDate: string;
  toDate: string;
  newCount: number;
  confirmedCount: number;
  doneCount: number;
  cancelledCount: number;
  estimatedOrderValueEuro: number;
  confirmedBookedValueEuro: number;
  completedServiceValueEuro: number;
  cancelledOrderValueEuro: number;
  /** Always null until a payments table exists. */
  actualReceivedPaymentsEuro: null;
  quotePendingCount: number;
  quoteSetCount: number;
  quoteSetEuro: number;
};

export type StatsSummary = {
  todayOrders: number;
  tomorrowOrders: number;
  newOrders: number;
  confirmedOrders: number;
  doneLast7Days: number;
};

function orderAmount(row: {
  pricing_mode?: unknown;
  price_euro?: unknown;
  quote_euro?: unknown;
}): number | null {
  const mode = String(row.pricing_mode ?? "fixed");
  if (mode === "quote") {
    return row.quote_euro == null ? null : Number(row.quote_euro);
  }
  return row.price_euro == null ? null : Number(row.price_euro);
}

export async function getFinanceSummary(
  fromDate?: string,
  toDate?: string,
): Promise<FinanceSummary> {
  assertSupabaseServiceKey();
  const settings = await getActiveOpsSettings();
  const today = dateInTimezone(new Date(), settings.timezone);
  const from = fromDate || addCalendarDays(today, -30);
  const to = toDate || today;

  const supabase = getSupabaseServer();
  const { data, error } = await supabase
    .from("projects1_orders")
    .select("status, price_euro, pricing_mode, quote_euro, service_date")
    .gte("service_date", from)
    .lte("service_date", to);

  if (error) throw new Error(error.message || "Не удалось загрузить финансы");

  const summary: FinanceSummary = {
    fromDate: from,
    toDate: to,
    newCount: 0,
    confirmedCount: 0,
    doneCount: 0,
    cancelledCount: 0,
    estimatedOrderValueEuro: 0,
    confirmedBookedValueEuro: 0,
    completedServiceValueEuro: 0,
    cancelledOrderValueEuro: 0,
    actualReceivedPaymentsEuro: null,
    quotePendingCount: 0,
    quoteSetCount: 0,
    quoteSetEuro: 0,
  };

  for (const row of data ?? []) {
    const status = String(row.status);
    const mode = String(row.pricing_mode ?? "fixed");
    const amount = orderAmount(row);

    if (mode === "quote") {
      if (row.quote_euro == null) summary.quotePendingCount += 1;
      else {
        summary.quoteSetCount += 1;
        summary.quoteSetEuro += Number(row.quote_euro);
      }
    }

    if (status === "cancelled") {
      summary.cancelledCount += 1;
      if (amount != null) summary.cancelledOrderValueEuro += amount;
      continue;
    }
    if (status === "new") {
      summary.newCount += 1;
      if (amount != null) summary.estimatedOrderValueEuro += amount;
      continue;
    }
    if (status === "confirmed") {
      summary.confirmedCount += 1;
      if (amount != null) summary.confirmedBookedValueEuro += amount;
      continue;
    }
    if (status === "done") {
      summary.doneCount += 1;
      if (amount != null) summary.completedServiceValueEuro += amount;
    }
  }

  const round = (n: number) => Math.round(n * 100) / 100;
  summary.estimatedOrderValueEuro = round(summary.estimatedOrderValueEuro);
  summary.confirmedBookedValueEuro = round(summary.confirmedBookedValueEuro);
  summary.completedServiceValueEuro = round(summary.completedServiceValueEuro);
  summary.cancelledOrderValueEuro = round(summary.cancelledOrderValueEuro);
  summary.quoteSetEuro = round(summary.quoteSetEuro);
  return summary;
}

export async function getStatsSummary(): Promise<StatsSummary> {
  assertSupabaseServiceKey();
  const settings = await getActiveOpsSettings();
  const today = dateInTimezone(new Date(), settings.timezone);
  const tomorrow = addCalendarDays(today, 1);
  const weekAgo = addCalendarDays(today, -7);

  const supabase = getSupabaseServer();
  const [todayRes, tomorrowRes, newRes, confirmedRes, doneRes] = await Promise.all([
    supabase
      .from("projects1_orders")
      .select("id", { count: "exact", head: true })
      .eq("service_date", today)
      .neq("status", "cancelled"),
    supabase
      .from("projects1_orders")
      .select("id", { count: "exact", head: true })
      .eq("service_date", tomorrow)
      .neq("status", "cancelled"),
    supabase
      .from("projects1_orders")
      .select("id", { count: "exact", head: true })
      .eq("status", "new"),
    supabase
      .from("projects1_orders")
      .select("id", { count: "exact", head: true })
      .eq("status", "confirmed"),
    supabase
      .from("projects1_orders")
      .select("id", { count: "exact", head: true })
      .eq("status", "done")
      .gte("service_date", weekAgo),
  ]);

  return {
    todayOrders: todayRes.count ?? 0,
    tomorrowOrders: tomorrowRes.count ?? 0,
    newOrders: newRes.count ?? 0,
    confirmedOrders: confirmedRes.count ?? 0,
    doneLast7Days: doneRes.count ?? 0,
  };
}

export function formatFinanceSummary(s: FinanceSummary): string {
  return [
    `Финансы ${s.fromDate} → ${s.toDate}`,
    `Оценка (new): ${s.newCount} · ${s.estimatedOrderValueEuro} EUR`,
    `Забронировано (confirmed): ${s.confirmedCount} · ${s.confirmedBookedValueEuro} EUR`,
    `Выполнено (done): ${s.doneCount} · ${s.completedServiceValueEuro} EUR`,
    `Отменено: ${s.cancelledCount} · ${s.cancelledOrderValueEuro} EUR`,
    `Quote без оценки: ${s.quotePendingCount}`,
    `Quote с суммой: ${s.quoteSetCount} · ${s.quoteSetEuro} EUR`,
    "Фактически полученные платежи: не учитываются (нет платёжного журнала).",
    "Суммы confirmed/done — booked value, не выручка и не оплата.",
  ].join("\n");
}

export function formatStatsSummary(s: StatsSummary): string {
  return [
    "Статистика HAVENLY",
    `Сегодня: ${s.todayOrders}`,
    `Завтра: ${s.tomorrowOrders}`,
    `Новые заявки: ${s.newOrders}`,
    `Подтверждённые: ${s.confirmedOrders}`,
    `Выполнено за 7 дней: ${s.doneLast7Days}`,
  ].join("\n");
}
