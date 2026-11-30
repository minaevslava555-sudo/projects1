import { InlineKeyboard, type Context } from "grammy";
import {
  clearEphemeralMessages,
  renderMenu,
} from "../menu";

export function opsHomeKeyboard() {
  return new InlineKeyboard()
    .text("Новые заявки", "o:list:new")
    .text("Все заказы", "o:list:all")
    .row()
    .text("Сегодня", "o:list:today")
    .text("Завтра", "o:list:tomorrow")
    .row()
    .text("Ожидают подтверждения", "o:list:pending")
    .text("История", "o:list:history")
    .row()
    .text("Команда", "o:team")
    .text("Расписание", "o:schedule")
    .row()
    .text("Финансы", "o:finance")
    .text("Статистика", "o:stats")
    .row()
    .text("AI-ассистент", "o:ai")
    .text("Настройки", "o:settings")
    .row()
    .text("Клиентское меню", "m:home");
}

export function opsOrderKeyboard(orderId: string) {
  return new InlineKeyboard()
    .text("Подтвердить", `o:confirm:${orderId}`)
    .text("Отклонить", `o:cancel:${orderId}`)
    .row()
    .text("Перенести", `o:resched:${orderId}`)
    .text("Назначить", `o:assign:${orderId}`)
    .row()
    .text("Quote", `o:quote:${orderId}`)
    .text("Клиенту", `o:notify:${orderId}`)
    .row()
    .text("« В меню", "o:home");
}

export function opsListBackKeyboard() {
  return new InlineKeyboard().text("« В меню", "o:home");
}

/** Critical action confirmation — token is 16 hex chars (callback_data ≤ 64). */
export function opsConfirmKeyboard(token: string) {
  return new InlineKeyboard()
    .text("Да, подтвердить", `o:ok:${token}`)
    .text("Отмена", `o:no:${token}`);
}

export function opsNotifyKeyboard(orderId: string) {
  return new InlineKeyboard()
    .text("Открыть", `o:view:${orderId}`)
    .text("Подтвердить", `o:confirm:${orderId}`)
    .row()
    .text("Отклонить", `o:cancel:${orderId}`);
}

export async function showOpsHomeMenu(api: Context["api"], chatId: number) {
  await clearEphemeralMessages(api, chatId);
  const text = [
    "HAVENLY · панель управления",
    "Выберите раздел. Действия с заказами доступны только администраторам.",
  ].join("\n");
  await renderMenu(api, chatId, text, opsHomeKeyboard());
}
