/**
 * Client notification channel stub (draft-only).
 * Never marks undelivered messages as delivered.
 * Never sends live email/SMS/WhatsApp.
 */

import {
  getActiveOpsSettings,
  isOpsFeatureEnabled,
  renderTemplate,
} from "@/lib/ops-settings";
import {
  getOpsOrderById,
  recordOrderEvent,
  type OpsOrderRow,
} from "@/lib/orders-admin";

export type ClientNotifyChannel = "stub" | "whatsapp" | "sms" | "email";

export type ClientNotifyDeliveryStatus =
  | "draft_only"
  | "not_delivered"
  | "channel_not_implemented";

export type ClientNotifyResult = {
  ok: boolean;
  channel: ClientNotifyChannel;
  preview: string;
  /** Always false until a real provider is integrated. */
  delivered: false;
  deliveryStatus: ClientNotifyDeliveryStatus;
  reason: string;
};

function pickTemplate(
  order: OpsOrderRow,
  kind: "confirmed" | "cancelled" | "quote",
  templates: Record<string, string>,
): string {
  if (kind === "confirmed") return templates.orderConfirmed || "";
  if (kind === "cancelled") return templates.orderCancelled || "";
  return templates.quoteReady || "";
}

export function buildClientMessagePreview(
  order: OpsOrderRow,
  kind: "confirmed" | "cancelled" | "quote",
  templates: Record<string, string>,
): string {
  const template = pickTemplate(order, kind, templates);
  return renderTemplate(template, {
    orderRef: order.order_ref || order.id.slice(0, 8),
    date: order.service_date || "",
    time: order.preferred_time || "",
    quoteEuro: order.quote_euro ?? "",
    name: order.name,
  });
}

/**
 * Prepares a client message draft and records an audit event.
 * Does not send via any provider. delivered is always false.
 */
export async function prepareClientNotification(
  orderId: string,
  kind: "confirmed" | "cancelled" | "quote",
  actorTelegramId: string,
  channel: ClientNotifyChannel = "stub",
): Promise<ClientNotifyResult> {
  const order = await getOpsOrderById(orderId);
  if (!order) {
    return {
      ok: false,
      channel,
      preview: "",
      delivered: false,
      deliveryStatus: "not_delivered",
      reason: "Заказ не найден",
    };
  }

  const settings = await getActiveOpsSettings();
  if (!isOpsFeatureEnabled(settings, "clientNotifyStub")) {
    return {
      ok: false,
      channel,
      preview: "",
      delivered: false,
      deliveryStatus: "not_delivered",
      reason: "Черновики уведомлений клиенту отключены (feature flag)",
    };
  }

  const preview = buildClientMessagePreview(
    order,
    kind,
    settings.messageTemplates,
  );

  const deliveryStatus: ClientNotifyDeliveryStatus =
    channel === "stub" ? "draft_only" : "channel_not_implemented";

  await recordOrderEvent({
    orderId,
    eventType: "notify_client",
    actorTelegramId,
    payload: {
      channel,
      kind,
      preview,
      delivered: false,
      deliveryStatus,
      // phone intentionally omitted from audit payload (minimize PII retention)
    },
  });

  return {
    ok: true,
    channel,
    preview,
    delivered: false,
    deliveryStatus,
    reason:
      channel === "stub"
        ? "Статус: draft_only — сообщение НЕ отправлено клиенту. Доставка WhatsApp/SMS/email не подключена."
        : `Статус: channel_not_implemented (${channel}) — НЕ отправлено.`,
  };
}
