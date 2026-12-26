export type ConfirmedOrderSave = {
  ok: true;
  id: string;
  orderRef: string;
};

/** Strict success gate: HTTP 200 alone is not enough; `ok` must be boolean true. */
export function isConfirmedOrderSaveResponse(
  data: {
    ok?: unknown;
    id?: unknown;
    orderRef?: unknown;
  } | null | undefined,
): data is ConfirmedOrderSave {
  if (!data || data.ok !== true) return false;
  if (typeof data.id !== "string" || !data.id.trim()) return false;
  if (typeof data.orderRef !== "string" || !data.orderRef.trim()) return false;
  return true;
}
