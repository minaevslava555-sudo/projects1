import { createHash } from "crypto";
import { getSupabaseServer, supabaseEnv } from "@/lib/supabase/server";
import {
  DEFAULT_OPS_AI_LIMITS,
  validateOpsAiLimits,
  type OpsAiLimits,
} from "@/lib/ops-ai-limits";

export type OpsWorkingHours = { start: string; end: string };

export type OpsSettingsPayload = {
  timezone: string;
  workingHours: OpsWorkingHours;
  serviceCities: string[];
  messageTemplates: Record<string, string>;
  confirmTexts: Record<string, string>;
  aiOpsInstructions: string;
  featureFlags: Record<string, boolean>;
  /** Conservative Ops AI usage limits (server-validated). */
  aiLimits: OpsAiLimits;
};

/**
 * Single HAVENLY business timezone (Algarve / mainland Portugal).
 * DST is handled by the IANA zone; multi-branch TZ is out of product scope.
 */
export const OPS_BUSINESS_TIMEZONE = "Europe/Lisbon";

/** Central Algarve service area — aligned with messages/en.json + messages/pt-PT.json. */
export const DEFAULT_OPS_SETTINGS: OpsSettingsPayload = {
  timezone: OPS_BUSINESS_TIMEZONE,
  workingHours: { start: "09:00", end: "19:00" },
  serviceCities: [
    "Faro",
    "Loulé",
    "Quarteira",
    "Vilamoura",
    "Almancil",
    "Albufeira",
  ],
  messageTemplates: {
    orderConfirmed:
      "Your HAVENLY booking {{orderRef}} is confirmed for {{date}} {{time}}.",
    orderCancelled: "Your HAVENLY booking {{orderRef}} was cancelled.",
    quoteReady:
      "We prepared a repair quote of {{quoteEuro}} EUR for order {{orderRef}}.",
  },
  confirmTexts: {
    ru: "Заказ подтверждён.",
    en: "Order confirmed.",
    "pt-PT": "Pedido confirmado.",
  },
  aiOpsInstructions:
    "You are the HAVENLY operations assistant. Answer only from provided order/schedule context. Never invent prices or PII. Prefer concise Russian replies unless asked for EN or pt-PT.",
  featureFlags: {
    opsFinance: true,
    opsStats: true,
    opsAi: true,
    clientNotifyStub: true,
  },
  aiLimits: { ...DEFAULT_OPS_AI_LIMITS },
};

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

export function checksumPayload(payload: OpsSettingsPayload): string {
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 16);
}

/** Validate editable settings. Rejects secret-like keys in payload. */
export function validateOpsSettingsPayload(
  raw: unknown,
): { ok: true; payload: OpsSettingsPayload } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "payload must be an object" };
  }
  const data = raw as Record<string, unknown>;
  for (const key of Object.keys(data)) {
    const lower = key.toLowerCase();
    if (
      lower.includes("token") ||
      lower.includes("secret") ||
      lower.includes("password") ||
      lower.includes("api_key") ||
      lower.includes("apikey")
    ) {
      return { ok: false, error: `Secret-like key forbidden: ${key}` };
    }
  }

  const timezoneRaw =
    typeof data.timezone === "string" && data.timezone.trim()
      ? data.timezone.trim()
      : OPS_BUSINESS_TIMEZONE;
  if (timezoneRaw !== OPS_BUSINESS_TIMEZONE) {
    return {
      ok: false,
      error: `timezone must be ${OPS_BUSINESS_TIMEZONE} (HAVENLY Algarve only)`,
    };
  }
  const timezone = OPS_BUSINESS_TIMEZONE;

  const wh = data.workingHours;
  let workingHours = DEFAULT_OPS_SETTINGS.workingHours;
  if (wh && typeof wh === "object" && !Array.isArray(wh)) {
    const start = String((wh as OpsWorkingHours).start ?? "");
    const end = String((wh as OpsWorkingHours).end ?? "");
    if (!TIME_RE.test(start) || !TIME_RE.test(end)) {
      return { ok: false, error: "workingHours must be HH:MM" };
    }
    workingHours = { start, end };
  }

  const serviceCities = Array.isArray(data.serviceCities)
    ? data.serviceCities.filter((c): c is string => typeof c === "string" && c.trim().length > 0)
    : DEFAULT_OPS_SETTINGS.serviceCities;

  const messageTemplates =
    data.messageTemplates &&
    typeof data.messageTemplates === "object" &&
    !Array.isArray(data.messageTemplates)
      ? Object.fromEntries(
          Object.entries(data.messageTemplates as Record<string, unknown>).filter(
            (entry): entry is [string, string] => typeof entry[1] === "string",
          ),
        )
      : DEFAULT_OPS_SETTINGS.messageTemplates;

  const confirmTexts =
    data.confirmTexts &&
    typeof data.confirmTexts === "object" &&
    !Array.isArray(data.confirmTexts)
      ? Object.fromEntries(
          Object.entries(data.confirmTexts as Record<string, unknown>).filter(
            (entry): entry is [string, string] => typeof entry[1] === "string",
          ),
        )
      : DEFAULT_OPS_SETTINGS.confirmTexts;

  const aiOpsInstructions =
    typeof data.aiOpsInstructions === "string" && data.aiOpsInstructions.trim()
      ? data.aiOpsInstructions.trim().slice(0, 8000)
      : DEFAULT_OPS_SETTINGS.aiOpsInstructions;

  const featureFlags =
    data.featureFlags &&
    typeof data.featureFlags === "object" &&
    !Array.isArray(data.featureFlags)
      ? Object.fromEntries(
          Object.entries(data.featureFlags as Record<string, unknown>).map(([k, v]) => [
            k,
            Boolean(v),
          ]),
        )
      : DEFAULT_OPS_SETTINGS.featureFlags;

  const aiLimitsResult = validateOpsAiLimits(data.aiLimits);
  if (!aiLimitsResult.ok) return { ok: false, error: aiLimitsResult.error };

  return {
    ok: true,
    payload: {
      timezone,
      workingHours,
      serviceCities,
      messageTemplates,
      confirmTexts,
      aiOpsInstructions,
      featureFlags,
      aiLimits: aiLimitsResult.limits,
    },
  };
}

/** Server-side feature flag gate (never rely on hidden menu buttons alone). */
export function isOpsFeatureEnabled(
  settings: OpsSettingsPayload,
  flag: string,
): boolean {
  if (!(flag in settings.featureFlags)) {
    // Unknown flags default off (fail-closed) except known defaults already present.
    return false;
  }
  return settings.featureFlags[flag] === true;
}

export function renderTemplate(
  template: string,
  vars: Record<string, string | number | null | undefined>,
): string {
  return template.replace(/\{\{(\w+)\}\}/g, (_, key: string) => {
    const value = vars[key];
    return value == null ? "" : String(value);
  });
}

/** Calendar YYYY-MM-DD in the ops timezone (fallback UTC). */
export function dateInTimezone(
  instant: Date,
  timeZone: string,
): string {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(instant);
    const y = parts.find((p) => p.type === "year")?.value;
    const m = parts.find((p) => p.type === "month")?.value;
    const d = parts.find((p) => p.type === "day")?.value;
    if (y && m && d) return `${y}-${m}-${d}`;
  } catch {
    // invalid timezone
  }
  return instant.toISOString().slice(0, 10);
}

export function addCalendarDays(isoDate: string, days: number): string {
  const [y, m, d] = isoDate.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

export async function getActiveOpsSettings(): Promise<OpsSettingsPayload> {
  if (!supabaseEnv()) return { ...DEFAULT_OPS_SETTINGS };

  try {
    const supabase = getSupabaseServer();
    const { data, error } = await supabase
      .from("projects1_ops_settings")
      .select("payload")
      .eq("status", "active")
      .maybeSingle();
    if (error || !data?.payload) return { ...DEFAULT_OPS_SETTINGS };
    const validated = validateOpsSettingsPayload(data.payload);
    if (!validated.ok) {
      // Incompatible TZ must not mask other fields (e.g. workingHours 10–22)
      // with DEFAULT 09–19 — fail closed instead of silent substitution.
      if (validated.error.includes("timezone must be")) {
        throw new Error(validated.error);
      }
      return { ...DEFAULT_OPS_SETTINGS };
    }
    return validated.payload;
  } catch (err) {
    if (err instanceof Error && err.message.includes("timezone must be")) {
      throw err;
    }
    return { ...DEFAULT_OPS_SETTINGS };
  }
}

export async function createOpsSettingsDraft(
  payloadInput: unknown,
  createdBy: string,
  note?: string,
): Promise<{ id: string; version: number }> {
  const validated = validateOpsSettingsPayload(payloadInput);
  if (!validated.ok) throw new Error(validated.error);

  const supabase = getSupabaseServer();
  const { data: latest } = await supabase
    .from("projects1_ops_settings")
    .select("version")
    .order("version", { ascending: false })
    .limit(1)
    .maybeSingle();

  const version = (latest?.version ?? 0) + 1;
  const payload = validated.payload;
  const { data, error } = await supabase
    .from("projects1_ops_settings")
    .insert({
      version,
      status: "draft",
      payload,
      checksum: checksumPayload(payload),
      note: note ?? null,
      created_by: createdBy,
    })
    .select("id, version")
    .single();

  if (error || !data) {
    throw new Error(error?.message || "Не удалось создать draft настроек");
  }

  await supabase.from("projects1_ops_settings_events").insert({
    action: "create_draft",
    actor: createdBy,
    to_version: version,
    diff_summary: note ?? "draft created",
  });

  return { id: data.id as string, version: data.version as number };
}

export async function activateOpsSettings(
  draftId: string,
): Promise<OpsSettingsPayload> {
  const supabase = getSupabaseServer();
  const { data, error } = await supabase.rpc("projects1_activate_ops_settings", {
    p_id: draftId,
  });
  if (error) throw new Error(error.message || "Не удалось активировать настройки");
  const row = Array.isArray(data) ? data[0] : data;
  const validated = validateOpsSettingsPayload(row?.payload);
  if (!validated.ok) {
    if (validated.error.includes("timezone must be")) {
      throw new Error(validated.error);
    }
    throw new Error(validated.error || "Activated settings payload invalid");
  }
  return validated.payload;
}

export async function restoreOpsSettingsAsDraft(
  version: number,
  createdBy: string,
): Promise<{ id: string; version: number }> {
  const supabase = getSupabaseServer();
  const { data: archived, error } = await supabase
    .from("projects1_ops_settings")
    .select("payload, note")
    .eq("version", version)
    .maybeSingle();
  if (error || !archived) throw new Error("Версия настроек не найдена");

  const created = await createOpsSettingsDraft(
    archived.payload,
    createdBy,
    `restore from v${version}`,
  );

  await supabase.from("projects1_ops_settings_events").insert({
    action: "restore_draft",
    actor: createdBy,
    from_version: version,
    to_version: created.version,
    diff_summary: `restored v${version} as draft v${created.version}`,
  });

  return created;
}
