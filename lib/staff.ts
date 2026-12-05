import { assertSupabaseServiceKey, getSupabaseServer } from "@/lib/supabase/server";

export type StaffRole = "admin" | "manager" | "specialist";

export type StaffMember = {
  id: string;
  full_name: string;
  role: StaffRole;
  telegram_user_id: string | null;
  phone: string | null;
  services: string[];
  active: boolean;
};

function mapStaff(raw: Record<string, unknown>): StaffMember {
  return {
    id: String(raw.id),
    full_name: String(raw.full_name ?? ""),
    role: raw.role as StaffRole,
    telegram_user_id: (raw.telegram_user_id as string) ?? null,
    phone: (raw.phone as string) ?? null,
    services: Array.isArray(raw.services)
      ? raw.services.filter((s): s is string => typeof s === "string")
      : [],
    active: Boolean(raw.active),
  };
}

export async function listActiveStaff(): Promise<StaffMember[]> {
  assertSupabaseServiceKey();
  const supabase = getSupabaseServer();
  const { data, error } = await supabase
    .from("projects1_staff")
    .select("id, full_name, role, telegram_user_id, phone, services, active")
    .eq("active", true)
    .order("full_name", { ascending: true });
  if (error) throw new Error(error.message || "Не удалось загрузить команду");
  return (data ?? []).map((row) => mapStaff(row as Record<string, unknown>));
}

/** PostgREST embed must name the FK: orders↔staff is also linked via assignments M2M. */
export const STAFF_SCHEDULE_ORDER_SELECT =
  "order_ref, service, preferred_time, status, assigned_staff_id, projects1_staff!projects1_orders_assigned_staff_fk(full_name)";

export async function getStaffSchedule(dayIso: string): Promise<
  Array<{
    staffName: string;
    orderRef: string | null;
    service: string;
    preferredTime: string | null;
    status: string;
  }>
> {
  assertSupabaseServiceKey();
  const supabase = getSupabaseServer();
  const { data, error } = await supabase
    .from("projects1_orders")
    .select(STAFF_SCHEDULE_ORDER_SELECT)
    .eq("service_date", dayIso)
    .neq("status", "cancelled")
    .not("assigned_staff_id", "is", null)
    .order("preferred_time", { ascending: true });

  if (error) throw new Error(error.message || "Не удалось загрузить расписание");

  return (data ?? []).map((row) => {
    const r = row as Record<string, unknown>;
    const staffJoin = r.projects1_staff as { full_name?: string } | null;
    return {
      staffName: staffJoin?.full_name ?? "—",
      orderRef: (r.order_ref as string) ?? null,
      service: String(r.service ?? ""),
      preferredTime: (r.preferred_time as string) ?? null,
      status: String(r.status ?? ""),
    };
  });
}

export function formatStaffList(members: StaffMember[]): string {
  if (!members.length) {
    return "Команда пуста. Добавьте сотрудников в projects1_staff.";
  }
  return [
    "Команда HAVENLY:",
    ...members.map(
      (m) =>
        `• ${m.full_name} (${m.role})${m.services.length ? ` — ${m.services.join(", ")}` : ""}`,
    ),
  ].join("\n");
}

export function formatSchedule(
  dayIso: string,
  rows: Awaited<ReturnType<typeof getStaffSchedule>>,
): string {
  if (!rows.length) return `Расписание на ${dayIso}: назначений нет.`;
  return [
    `Расписание на ${dayIso}:`,
    ...rows.map(
      (r) =>
        `• ${r.preferredTime || "—"} ${r.staffName} — ${r.service} #${r.orderRef || "?"} [${r.status}]`,
    ),
  ].join("\n");
}
