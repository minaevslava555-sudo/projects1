/**
 * HAVENLY order lifecycle FSM (existing statuses only).
 *
 * Semantics:
 * - new: freshly submitted booking (default insert)
 * - confirmed: accepted by ops
 * - done: service completed
 * - cancelled: rejected / cancelled (terminal for ops mutations)
 *
 * Customer booking always inserts status=new; this FSM only governs ops mutations.
 */

export type OrderStatus = "new" | "confirmed" | "done" | "cancelled";

/** Explicit allowed edges. Same-status is handled as idempotent no-op separately. */
export const ORDER_STATUS_TRANSITIONS: Record<OrderStatus, readonly OrderStatus[]> = {
  new: ["confirmed", "cancelled"],
  confirmed: ["done", "cancelled"],
  done: [],
  cancelled: [],
} as const;

export type TransitionResult =
  | { ok: true; kind: "apply"; from: OrderStatus; to: OrderStatus }
  | { ok: true; kind: "idempotent"; status: OrderStatus }
  | { ok: false; error: string };

export function isOrderStatus(value: unknown): value is OrderStatus {
  return (
    value === "new" ||
    value === "confirmed" ||
    value === "done" ||
    value === "cancelled"
  );
}

export function canTransitionOrderStatus(
  from: OrderStatus,
  to: OrderStatus,
): TransitionResult {
  if (from === to) {
    return { ok: true, kind: "idempotent", status: from };
  }
  const allowed = ORDER_STATUS_TRANSITIONS[from];
  if (!allowed.includes(to)) {
    return {
      ok: false,
      error: `Переход ${from} → ${to} запрещён`,
    };
  }
  return { ok: true, kind: "apply", from, to };
}

/** Mutations that change schedule/assignment/quote require a non-cancelled, non-done order. */
export function assertOrderMutableForOps(status: OrderStatus): void {
  if (status === "cancelled") {
    throw new Error("Отменённый заказ нельзя изменять");
  }
  if (status === "done") {
    throw new Error("Завершённый заказ нельзя изменять");
  }
}

export function formatStatusTransitionMatrix(): string {
  const lines = [
    "Order status transition matrix:",
    "new → confirmed | cancelled | new(idempotent)",
    "confirmed → done | cancelled | confirmed(idempotent)",
    "done → done(idempotent only)",
    "cancelled → cancelled(idempotent only)",
  ];
  return lines.join("\n");
}
