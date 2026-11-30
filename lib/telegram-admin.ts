/**
 * Telegram admin ACL for ops panel.
 * Authorization binds to Telegram user identity (from.id), not chat.id alone.
 * Ops is private-chat only unless group support is explicitly approved later.
 *
 * Role matrix (proposed / current enforcement):
 * - admin (env allowlist OR staff.role=admin): full Ops panel
 * - manager (staff.role=manager): NO unrestricted Ops until matrix approved
 * - specialist: no Ops admin access
 */

import { getSupabaseServer, supabaseEnv } from "@/lib/supabase/server";

/** Closed env bag for unit tests — avoids NodeJS.ProcessEnv / NODE_ENV casts. */
export type TelegramAdminEnv = {
  TELEGRAM_ADMIN_CHAT_ID?: string;
  TELEGRAM_PUBLIC_AI_ENABLED?: string;
};

export type OpsActor = {
  userId: number | string;
  chatId: number | string;
  chatType?: string | null;
};

function readEnv(env?: TelegramAdminEnv): TelegramAdminEnv {
  return env ?? (process.env as TelegramAdminEnv);
}

export function adminChatIdsFromEnv(env?: TelegramAdminEnv): string[] {
  const raw = readEnv(env).TELEGRAM_ADMIN_CHAT_ID?.trim() ?? "";
  if (!raw) return [];
  return raw
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
}

export function normalizeTelegramChatId(chatId: number | string): string {
  return String(chatId).trim();
}

/**
 * Public customer AI on the shared bot token.
 * Fail-closed: enabled only when TELEGRAM_PUBLIC_AI_ENABLED is exactly "1".
 */
export function isTelegramPublicAiEnabled(env?: TelegramAdminEnv): boolean {
  return readEnv(env).TELEGRAM_PUBLIC_AI_ENABLED === "1";
}

export function isPrivateTelegramChat(chatType?: string | null): boolean {
  return chatType == null || chatType === "private";
}

export function isEnvTelegramAdmin(
  userId: number | string,
  env?: TelegramAdminEnv,
): boolean {
  const id = normalizeTelegramChatId(userId);
  if (!id) return false;
  return adminChatIdsFromEnv(env).includes(id);
}

async function isStaffOpsAdmin(userId: number | string): Promise<boolean> {
  if (!supabaseEnv()) return false;
  try {
    const supabase = getSupabaseServer();
    // Until manager matrix is approved: only staff.role = admin.
    const { data, error } = await supabase
      .from("projects1_staff")
      .select("id, role")
      .eq("telegram_user_id", normalizeTelegramChatId(userId))
      .eq("active", true)
      .eq("role", "admin")
      .maybeSingle();
    if (error || !data) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * True when this Telegram *user* may use the ops panel.
 * Prefer userId; do not authorize from chatId alone when userId is available.
 */
export async function isTelegramAdmin(
  userId: number | string,
  env?: TelegramAdminEnv,
): Promise<boolean> {
  if (isEnvTelegramAdmin(userId, env)) return true;
  return isStaffOpsAdmin(userId);
}

/** Sync gate for unit tests / pure paths (env allowlist only). */
export function requireEnvTelegramAdmin(
  userId: number | string,
  env?: TelegramAdminEnv,
): void {
  if (!isEnvTelegramAdmin(userId, env)) {
    throw new Error("Недостаточно прав");
  }
}

/**
 * Full Ops entry gate: private chat + authenticated admin user.
 * Re-run before every sensitive AI / mutation path.
 */
export async function requireOpsAdminActor(
  actor: OpsActor,
  env?: TelegramAdminEnv,
): Promise<void> {
  if (!isPrivateTelegramChat(actor.chatType)) {
    throw new Error("Ops доступен только в личном чате с ботом");
  }
  const userId = normalizeTelegramChatId(actor.userId);
  const chatId = normalizeTelegramChatId(actor.chatId);
  if (!userId) throw new Error("Недостаточно прав");
  // In private chats chat.id === user.id; reject mismatches (forged/group edge cases).
  if (chatId && chatId !== userId) {
    throw new Error("Недостаточно прав");
  }
  if (!(await isTelegramAdmin(userId, env))) {
    throw new Error("Недостаточно прав");
  }
}

export function proposedRolePermissionMatrix(): string {
  return [
    "Proposed role permission matrix (not fully product-approved):",
    "- admin: full Ops (orders, schedule, finance, stats, AI, settings view, quotes)",
    "- manager: deferred — NO unrestricted Ops until explicit approval",
    "- specialist: view assigned schedule only (future); no status/quote/cancel today",
    "Current enforcement: env TELEGRAM_ADMIN_CHAT_ID users + staff.role=admin only.",
  ].join("\n");
}
