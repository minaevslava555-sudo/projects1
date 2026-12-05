import type { Bot } from "grammy";
import {
  assignOrderStaff,
  formatOrderBrief,
  formatOrderDetail,
  getOpsOrderById,
  listOpsOrders,
  normalizeQuoteEuro,
  rescheduleOrder,
  setOrderQuote,
  updateOrderStatus,
  type OrderListFilter,
  type OpsOrderRow,
} from "@/lib/orders-admin";
import {
  formatFinanceSummary,
  formatStatsSummary,
  getFinanceSummary,
  getStatsSummary,
} from "@/lib/ops-finance";
import {
  addCalendarDays,
  dateInTimezone,
  getActiveOpsSettings,
  isOpsFeatureEnabled,
} from "@/lib/ops-settings";
import {
  formatSchedule,
  formatStaffList,
  getStaffSchedule,
  listActiveStaff,
} from "@/lib/staff";
import { prepareClientNotification } from "@/lib/client-notify";
import { askOpsAgent } from "@/lib/ops-ai";
import {
  clearChatHistory,
  getChatHistory,
  saveChatHistory,
} from "@/lib/agent-store";
import {
  claimOpsPending,
  classifyOpsMutationError,
  clearOpsPending,
  completeOpsPending,
  consumeOpsPending,
  createOpsPendingToken,
  getOpsPending,
  getOpsPendingByToken,
  isOpsPendingStorageAvailable,
  opsPendingUnavailableMessage,
  releaseOpsPending,
  setOpsPending,
  type OpsPendingRecord,
} from "@/lib/ops-pending";
import {
  requireOpsAdminActor,
  type OpsActor,
} from "@/lib/telegram-admin";
import {
  clearEphemeralMessages,
  renderMenu,
  trackEphemeralMessages,
} from "../menu";
import {
  opsConfirmKeyboard,
  opsListBackKeyboard,
  opsOrderKeyboard,
  showOpsHomeMenu,
} from "./menu";

const TELEGRAM_LIMIT = 4000;

export type OpsHandlerContext = OpsActor;

async function requirePendingStore(): Promise<void> {
  if (!isOpsPendingStorageAvailable()) {
    throw new Error(opsPendingUnavailableMessage());
  }
}

async function sendEphemeral(
  api: Bot["api"],
  chatId: number,
  text: string,
): Promise<void> {
  const ids: number[] = [];
  for (let i = 0; i < text.length; i += TELEGRAM_LIMIT) {
    const sent = await api.sendMessage(chatId, text.slice(i, i + TELEGRAM_LIMIT), {
      link_preview_options: { is_disabled: true },
    });
    ids.push(sent.message_id);
  }
  await trackEphemeralMessages(chatId, ids);
}

async function showOrderList(
  api: Bot["api"],
  chatId: number,
  filter: OrderListFilter,
): Promise<void> {
  await clearEphemeralMessages(api, chatId);
  const orders = await listOpsOrders(filter, 12);
  const title: Record<OrderListFilter, string> = {
    new: "Новые заявки",
    all: "Все заказы",
    today: "Сегодня",
    tomorrow: "Завтра",
    pending: "Ожидают подтверждения",
    history: "История заказов",
  };

  if (!orders.length) {
    await renderMenu(
      api,
      chatId,
      `${title[filter]}\n\nПусто.`,
      opsListBackKeyboard(),
    );
    return;
  }

  const keyboard = opsListBackKeyboard();
  for (const order of orders) {
    const label = formatOrderBrief(order).slice(0, 64);
    keyboard.row().text(label, `o:view:${order.id}`);
  }

  await renderMenu(api, chatId, `${title[filter]}\nВыберите заказ:`, keyboard);
}

async function showOrderDetail(
  api: Bot["api"],
  chatId: number,
  orderId: string,
): Promise<void> {
  await clearEphemeralMessages(api, chatId);
  const order = await getOpsOrderById(orderId);
  if (!order) {
    await renderMenu(api, chatId, "Заказ не найден.", opsListBackKeyboard());
    return;
  }
  await renderMenu(api, chatId, formatOrderDetail(order), opsOrderKeyboard(order.id));
}

function snapshotFields(order: OpsOrderRow) {
  return {
    expectedStatus: order.status,
    expectedServiceDate: order.service_date,
    expectedPreferredTime: order.preferred_time,
    expectedAssignedStaffId: order.assigned_staff_id,
    expectedQuoteEuro: order.quote_euro,
  };
}

async function beginCriticalConfirm(
  api: Bot["api"],
  actor: OpsHandlerContext,
  kind: OpsPendingRecord["kind"],
  order: OpsOrderRow,
  summary: string,
  proposed: Partial<OpsPendingRecord>,
): Promise<void> {
  await requirePendingStore();
  const chatId = Number(actor.chatId);
  const token = createOpsPendingToken();
  await setOpsPending(chatId, {
    token,
    kind,
    adminChatId: String(actor.userId),
    orderId: order.id,
    ...snapshotFields(order),
    ...proposed,
  });
  await clearEphemeralMessages(api, chatId);
  await renderMenu(
    api,
    chatId,
    `${summary}\n\nПодтвердите действие (действует ~10 мин).`,
    opsConfirmKeyboard(token),
  );
}

async function applyConfirmedAction(
  api: Bot["api"],
  actorCtx: OpsHandlerContext,
  pending: OpsPendingRecord,
): Promise<OpsOrderRow> {
  await requireOpsAdminActor(actorCtx);
  if (pending.adminChatId !== String(actorCtx.userId)) {
    throw new Error("Недостаточно прав");
  }
  if (!pending.orderId) throw new Error("Нет заказа в подтверждении");

  const actor = String(actorCtx.userId);
  // Stable across retries — RPC reconciles via dedupe_key if response was lost.
  const dedupe = pending.operationKey;
  let order: OpsOrderRow;

  if (pending.kind === "confirm_cancel") {
    order = await updateOrderStatus(pending.orderId, "cancelled", actor, {
      dedupeKey: dedupe,
      expectedStatus: pending.expectedStatus as OpsOrderRow["status"],
    });
  } else if (pending.kind === "confirm_status") {
    const next = (pending.proposedStatus || "confirmed") as OpsOrderRow["status"];
    order = await updateOrderStatus(pending.orderId, next, actor, {
      dedupeKey: dedupe,
      expectedStatus: pending.expectedStatus as OpsOrderRow["status"],
    });
  } else if (pending.kind === "confirm_reschedule") {
    if (!pending.proposedServiceDate || !pending.proposedPreferredTime) {
      throw new Error("Нет предложенного слота");
    }
    order = await rescheduleOrder(
      pending.orderId,
      pending.proposedServiceDate,
      pending.proposedPreferredTime,
      actor,
      {
        dedupeKey: dedupe,
        expectedStatus: pending.expectedStatus as OpsOrderRow["status"],
        expectedServiceDate: pending.expectedServiceDate,
        expectedPreferredTime: pending.expectedPreferredTime,
      },
    );
  } else if (pending.kind === "confirm_assign") {
    if (!pending.proposedStaffId) throw new Error("Нет специалиста");
    order = await assignOrderStaff(pending.orderId, pending.proposedStaffId, actor, {
      dedupeKey: dedupe,
      expectedStatus: pending.expectedStatus as OpsOrderRow["status"],
      expectedAssignedStaffId: pending.expectedAssignedStaffId,
      expectedServiceDate: pending.expectedServiceDate,
      expectedPreferredTime: pending.expectedPreferredTime,
    });
  } else if (pending.kind === "confirm_quote") {
    if (pending.proposedQuoteEuro == null) throw new Error("Нет суммы quote");
    order = await setOrderQuote(pending.orderId, pending.proposedQuoteEuro, actor, {
      dedupeKey: dedupe,
      expectedStatus: pending.expectedStatus as OpsOrderRow["status"],
      expectedQuoteEuro: pending.expectedQuoteEuro,
    });
  } else {
    throw new Error("Неизвестный тип подтверждения");
  }

  await showOrderDetail(api, Number(actorCtx.chatId), order.id);
  return order;
}

export async function handleOpsCallback(
  api: Bot["api"],
  chatId: number,
  data: string,
  answer: (text?: string) => Promise<void>,
  actorCtx?: OpsHandlerContext,
): Promise<boolean> {
  if (!data.startsWith("o:")) return false;

  const actor: OpsHandlerContext = actorCtx ?? {
    userId: chatId,
    chatId,
    chatType: "private",
  };

  try {
    await requireOpsAdminActor(actor);

    if (data === "o:home") {
      if (isOpsPendingStorageAvailable()) {
        await clearOpsPending(chatId).catch(() => undefined);
      }
      await showOpsHomeMenu(api, chatId);
      await answer();
      return true;
    }

    if (data.startsWith("o:list:")) {
      const filter = data.slice("o:list:".length) as OrderListFilter;
      await showOrderList(api, chatId, filter);
      await answer();
      return true;
    }

    if (data.startsWith("o:view:")) {
      await showOrderDetail(api, chatId, data.slice("o:view:".length));
      await answer();
      return true;
    }

    if (data.startsWith("o:ok:")) {
      const token = data.slice("o:ok:".length);
      await requirePendingStore();
      const pending = await getOpsPendingByToken(token);
      if (!pending) {
        await answer("Истекло");
        await sendEphemeral(api, chatId, "Подтверждение истекло или уже использовано.");
        return true;
      }
      if (pending.adminChatId !== String(actor.userId)) {
        await answer("Недостаточно прав");
        return true;
      }
      const claim = await claimOpsPending(chatId, pending);
      if (!claim.ok) {
        await answer(claim.reason === "busy" ? "Уже выполняется" : "Уже обработано");
        return true;
      }
      if (claim.reconciled) {
        await answer("Уже выполнено");
        if (pending.orderId) await showOrderDetail(api, chatId, pending.orderId);
        return true;
      }
      try {
        const order = await applyConfirmedAction(api, actor, claim.pending);
        await completeOpsPending(claim.pending, JSON.stringify({ orderId: order.id }));
        await answer("Готово");
      } catch (error) {
        const kind = classifyOpsMutationError(error);
        const message =
          error instanceof Error ? error.message : "Не удалось выполнить действие";
        if (kind === "definite") {
          await releaseOpsPending(claim.pending).catch(() => undefined);
          await clearOpsPending(chatId).catch(() => undefined);
          await sendEphemeral(api, chatId, message);
          await answer("Ошибка");
        } else {
          // Ambiguous: drop lease but keep pending + operationKey so retry
          // reclaims and RPC reconciles via dedupe (no duplicate audit).
          await releaseOpsPending(claim.pending).catch(() => undefined);
          await sendEphemeral(
            api,
            chatId,
            `${message}\n\nСтатус неопределён. Нажмите «Да» ещё раз или откройте заказ — повтор безопасен.`,
          );
          await answer("Проверьте заказ");
        }
      }
      return true;
    }

    if (data.startsWith("o:no:")) {
      const token = data.slice("o:no:".length);
      await requirePendingStore();
      const pending = await getOpsPendingByToken(token);
      if (pending && pending.adminChatId === String(actor.userId)) {
        await consumeOpsPending(chatId, pending).catch(() => undefined);
      }
      await clearOpsPending(chatId).catch(() => undefined);
      if (pending?.orderId) await showOrderDetail(api, chatId, pending.orderId);
      else await showOpsHomeMenu(api, chatId);
      await answer("Отменено");
      return true;
    }

    if (data.startsWith("o:confirm:")) {
      const orderId = data.slice("o:confirm:".length);
      const order = await getOpsOrderById(orderId);
      if (!order) throw new Error("Заказ не найден");
      if (order.status !== "new") {
        throw new Error("Подтверждение доступно только для статуса new");
      }
      await beginCriticalConfirm(
        api,
        actor,
        "confirm_status",
        order,
        `Подтвердить заказ #${order.order_ref || order.id.slice(0, 8)}?\nnew → confirmed`,
        { proposedStatus: "confirmed" },
      );
      await answer();
      return true;
    }

    if (data.startsWith("o:cancel:")) {
      const orderId = data.slice("o:cancel:".length);
      const order = await getOpsOrderById(orderId);
      if (!order) throw new Error("Заказ не найден");
      await beginCriticalConfirm(
        api,
        actor,
        "confirm_cancel",
        order,
        `Отменить заказ #${order.order_ref || order.id.slice(0, 8)}?\nТекущий статус: ${order.status}`,
        {},
      );
      await answer();
      return true;
    }

    if (data.startsWith("o:resched:")) {
      const orderId = data.slice("o:resched:".length);
      const order = await getOpsOrderById(orderId);
      if (!order) throw new Error("Заказ не найден");
      await requirePendingStore();
      await setOpsPending(chatId, {
        token: createOpsPendingToken(),
        kind: "reschedule_input",
        adminChatId: String(actor.userId),
        orderId,
        ...snapshotFields(order),
      });
      await clearEphemeralMessages(api, chatId);
      await sendEphemeral(
        api,
        chatId,
        `Перенос #${order.order_ref || order.id.slice(0, 8)}\nСейчас: ${order.service_date || "—"} ${order.preferred_time || "—"}\nОтправьте новый слот: YYYY-MM-DD HH:MM`,
      );
      await answer();
      return true;
    }

    if (data.startsWith("o:quote:")) {
      const orderId = data.slice("o:quote:".length);
      const order = await getOpsOrderById(orderId);
      if (!order) throw new Error("Заказ не найден");
      await requirePendingStore();
      await setOpsPending(chatId, {
        token: createOpsPendingToken(),
        kind: "quote_input",
        adminChatId: String(actor.userId),
        orderId,
        ...snapshotFields(order),
      });
      await clearEphemeralMessages(api, chatId);
      await sendEphemeral(
        api,
        chatId,
        `Quote #${order.order_ref || order.id.slice(0, 8)}\nСейчас: ${order.quote_euro ?? "нет"}\nВведите новую сумму EUR`,
      );
      await answer();
      return true;
    }

    if (data.startsWith("o:assign:")) {
      const orderId = data.slice("o:assign:".length);
      const order = await getOpsOrderById(orderId);
      if (!order) throw new Error("Заказ не найден");
      const staff = await listActiveStaff();
      if (!staff.length) {
        await answer("Нет сотрудников");
        await sendEphemeral(api, chatId, "Команда пуста. Добавьте строки в projects1_staff.");
        return true;
      }
      await requirePendingStore();
      await setOpsPending(chatId, {
        token: createOpsPendingToken(),
        kind: "assign_input",
        adminChatId: String(actor.userId),
        orderId,
        ...snapshotFields(order),
      });
      await clearEphemeralMessages(api, chatId);
      const lines = staff.map((s, i) => `${i + 1}. ${s.full_name} (${s.id.slice(0, 8)})`);
      await sendEphemeral(
        api,
        chatId,
        `Назначение #${order.order_ref || order.id.slice(0, 8)}\nСейчас: ${order.assigned_staff_id || "нет"}\nОтправьте номер или UUID:\n${lines.join("\n")}`,
      );
      await answer();
      return true;
    }

    if (data.startsWith("o:notify:")) {
      const orderId = data.slice("o:notify:".length);
      const order = await getOpsOrderById(orderId);
      const kind =
        order?.status === "cancelled"
          ? "cancelled"
          : order?.pricing_mode === "quote" && order.quote_euro
            ? "quote"
            : "confirmed";
      const settingsNotify = await getActiveOpsSettings();
      if (!isOpsFeatureEnabled(settingsNotify, "clientNotifyStub")) {
        await answer("Отключено");
        await sendEphemeral(
          api,
          chatId,
          "Черновики клиенту отключены (feature flag clientNotifyStub).",
        );
        return true;
      }
      const result = await prepareClientNotification(
        orderId,
        kind,
        String(actor.userId),
        "stub",
      );
      await clearEphemeralMessages(api, chatId);
      await sendEphemeral(
        api,
        chatId,
        result.ok
          ? `Клиенту НЕ отправлено (${result.deliveryStatus})\nКанал: ${result.channel}\n\n${result.preview}\n\n${result.reason}`
          : result.reason,
      );
      await answer(result.ok ? "Черновик" : "Ошибка");
      return true;
    }

    if (data === "o:team") {
      const staff = await listActiveStaff();
      await clearEphemeralMessages(api, chatId);
      await renderMenu(api, chatId, formatStaffList(staff), opsListBackKeyboard());
      await answer();
      return true;
    }

    if (data === "o:schedule") {
      const settings = await getActiveOpsSettings();
      const today = dateInTimezone(new Date(), settings.timezone);
      const rows = await getStaffSchedule(today);
      await clearEphemeralMessages(api, chatId);
      await renderMenu(api, chatId, formatSchedule(today, rows), opsListBackKeyboard());
      await answer();
      return true;
    }

    if (data === "o:finance") {
      const settings = await getActiveOpsSettings();
      if (!isOpsFeatureEnabled(settings, "opsFinance")) {
        await answer("Отключено");
        await sendEphemeral(api, chatId, "Финансы отключены (feature flag opsFinance).");
        return true;
      }
      const summary = await getFinanceSummary();
      await clearEphemeralMessages(api, chatId);
      await renderMenu(api, chatId, formatFinanceSummary(summary), opsListBackKeyboard());
      await answer();
      return true;
    }

    if (data === "o:stats") {
      const settings = await getActiveOpsSettings();
      if (!isOpsFeatureEnabled(settings, "opsStats")) {
        await answer("Отключено");
        await sendEphemeral(api, chatId, "Статистика отключена (feature flag opsStats).");
        return true;
      }
      const summary = await getStatsSummary();
      await clearEphemeralMessages(api, chatId);
      await renderMenu(api, chatId, formatStatsSummary(summary), opsListBackKeyboard());
      await answer();
      return true;
    }

    if (data === "o:settings") {
      const settings = await getActiveOpsSettings();
      const text = [
        "Настройки ops (active)",
        `Timezone: ${settings.timezone}`,
        `Часы: ${settings.workingHours.start}–${settings.workingHours.end}`,
        `Города: ${settings.serviceCities.join(", ")}`,
        `Flags: ${Object.entries(settings.featureFlags)
          .map(([k, v]) => `${k}=${v ? "on" : "off"}`)
          .join(", ")}`,
        "",
        "Редактирование payload — через Supabase draft/activate (projects1_ops_settings).",
        "Секреты API в настройках не хранятся.",
      ].join("\n");
      await clearEphemeralMessages(api, chatId);
      await renderMenu(api, chatId, text, opsListBackKeyboard());
      await answer();
      return true;
    }

    if (data === "o:ai") {
      const settings = await getActiveOpsSettings();
      if (!isOpsFeatureEnabled(settings, "opsAi")) {
        await answer("Отключено");
        await sendEphemeral(api, chatId, "Ops AI отключён (feature flag opsAi).");
        return true;
      }
      await requirePendingStore();
      await setOpsPending(chatId, {
        token: createOpsPendingToken(),
        kind: "ai",
        adminChatId: String(actor.userId),
      });
      await clearEphemeralMessages(api, chatId);
      await renderMenu(
        api,
        chatId,
        "AI-ассистент ops (read-only). Напишите вопрос о заказах или расписании.\nPII минимизируется. /reset — сброс диалога.",
        opsListBackKeyboard(),
      );
      await answer();
      return true;
    }

    await answer("Неизвестный пункт");
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : "Ошибка ops";
    await answer(message.slice(0, 180));
    await sendEphemeral(api, chatId, `Ошибка: ${message}`);
    return true;
  }
}

export async function handleOpsText(
  api: Bot["api"],
  chatId: number,
  text: string,
  actorCtx?: OpsHandlerContext,
): Promise<boolean> {
  const actor: OpsHandlerContext = actorCtx ?? {
    userId: chatId,
    chatId,
    chatType: "private",
  };

  try {
    await requireOpsAdminActor(actor);
  } catch {
    return false;
  }

  if (!isOpsPendingStorageAvailable()) {
    return false;
  }

  let pending: OpsPendingRecord | null;
  try {
    pending = await getOpsPending(chatId);
  } catch {
    return false;
  }
  if (!pending) return false;
  if (pending.adminChatId !== String(actor.userId)) {
    await sendEphemeral(api, chatId, "Недостаточно прав");
    return true;
  }

  try {
    if (pending.kind === "reschedule_input") {
      const match = text.trim().match(/^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2})$/);
      if (!match) {
        await sendEphemeral(api, chatId, "Формат: YYYY-MM-DD HH:MM");
        return true;
      }
      const order = pending.orderId ? await getOpsOrderById(pending.orderId) : null;
      if (!order) throw new Error("Заказ не найден");
      await beginCriticalConfirm(
        api,
        actor,
        "confirm_reschedule",
        order,
        [
          `Перенос #${order.order_ref || order.id.slice(0, 8)}`,
          `Было: ${order.service_date || "—"} ${order.preferred_time || "—"}`,
          `Будет: ${match[1]} ${match[2]}`,
        ].join("\n"),
        {
          proposedServiceDate: match[1],
          proposedPreferredTime: match[2],
        },
      );
      return true;
    }

    if (pending.kind === "quote_input") {
      const amount = Number(text.trim().replace(",", "."));
      const normalized = normalizeQuoteEuro(amount);
      if (normalized == null) {
        await sendEphemeral(api, chatId, "Введите корректную сумму EUR");
        return true;
      }
      const order = pending.orderId ? await getOpsOrderById(pending.orderId) : null;
      if (!order) throw new Error("Заказ не найден");
      await beginCriticalConfirm(
        api,
        actor,
        "confirm_quote",
        order,
        [
          `Quote #${order.order_ref || order.id.slice(0, 8)}`,
          `Было: ${order.quote_euro ?? "нет"}`,
          `Будет: ${normalized} EUR`,
        ].join("\n"),
        { proposedQuoteEuro: normalized },
      );
      return true;
    }

    if (pending.kind === "assign_input") {
      const staff = await listActiveStaff();
      const trimmed = text.trim();
      let staffId = trimmed;
      const asIndex = Number(trimmed);
      if (Number.isInteger(asIndex) && asIndex >= 1 && asIndex <= staff.length) {
        staffId = staff[asIndex - 1].id;
      } else if (trimmed.length === 8) {
        const found = staff.find((s) => s.id.startsWith(trimmed));
        if (found) staffId = found.id;
      }
      const member = staff.find((s) => s.id === staffId || s.id.startsWith(staffId));
      if (!member) {
        await sendEphemeral(api, chatId, "Специалист не найден");
        return true;
      }
      const order = pending.orderId ? await getOpsOrderById(pending.orderId) : null;
      if (!order) throw new Error("Заказ не найден");
      await beginCriticalConfirm(
        api,
        actor,
        "confirm_assign",
        order,
        [
          `Назначение #${order.order_ref || order.id.slice(0, 8)}`,
          `Было: ${order.assigned_staff_id || "нет"}`,
          `Будет: ${member.full_name} (${member.id.slice(0, 8)})`,
        ].join("\n"),
        { proposedStaffId: member.id },
      );
      return true;
    }

    if (pending.kind === "ai") {
      await api.sendChatAction(chatId, "typing");
      // Isolated from customer history (ops-<userId>, not numeric customer chat).
      const historyKey = `ops-${actor.userId}`;
      const history = await getChatHistory(historyKey);
      const answerText = await askOpsAgent({
        history,
        userText: text,
        actorUserId: actor.userId,
        chatId: actor.chatId,
        chatType: actor.chatType ?? undefined,
      });
      const next = [
        ...history,
        { role: "user" as const, content: text },
        { role: "assistant" as const, content: answerText },
      ];
      await saveChatHistory(historyKey, next);
      await clearEphemeralMessages(api, chatId);
      await sendEphemeral(api, chatId, answerText);
      return true;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "Ошибка";
    await sendEphemeral(api, chatId, `Ошибка: ${message}`);
    return true;
  }

  return false;
}

/** @deprecated process-local API removed — use Redis-backed helpers. */
export function getOpsPendingSync(): undefined {
  return undefined;
}

export async function resetOpsAi(
  chatId: number,
  userId: number | string = chatId,
): Promise<void> {
  if (isOpsPendingStorageAvailable()) {
    await clearOpsPending(chatId).catch(() => undefined);
  }
  await clearChatHistory(`ops-${userId}`);
}

export function tomorrowHint(): string {
  return addCalendarDays(dateInTimezone(new Date(), "Europe/Lisbon"), 1);
}

/** Compatibility exports used by bot/telegram.ts */
export async function setOpsPendingAi(actor: OpsHandlerContext): Promise<void> {
  await requireOpsAdminActor(actor);
  await requirePendingStore();
  await setOpsPending(actor.chatId, {
    token: createOpsPendingToken(),
    kind: "ai",
    adminChatId: String(actor.userId),
  });
}

export { clearOpsPending, setOpsPending, getOpsPending };
