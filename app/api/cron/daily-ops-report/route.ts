import { buildDailyOpsReport } from "@/lib/ops-ai";
import {
  beginDailyOpsReportAttempt,
  canDeliverDailyOpsReport,
  cronAuthOk,
  markDailyOpsReportAmbiguous,
  markDailyOpsReportDelivered,
  markDailyOpsReportFailed,
  OPS_REPORT_SCHEDULE_LIMITATION,
  OPS_REPORT_TIMEZONE,
} from "@/lib/ops-daily-report";
import { adminChatIdsFromEnv } from "@/lib/telegram-admin";

export const runtime = "nodejs";
export const maxDuration = 60;

async function sendReport(text: string): Promise<{ delivered: number; failed: number }> {
  const token = process.env.TOKEN_TELEGRAM?.trim();
  const chatIds = adminChatIdsFromEnv();
  if (!token || !chatIds.length) {
    throw new Error("Не задан TOKEN_TELEGRAM или TELEGRAM_ADMIN_CHAT_ID");
  }

  let delivered = 0;
  let failed = 0;
  for (const chatId of chatIds) {
    try {
      const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: chatId,
          text,
          disable_web_page_preview: true,
        }),
        cache: "no-store",
      });
      if (!response.ok) {
        failed += 1;
        console.error("[cron/daily-ops-report] send failed", chatId);
        continue;
      }
      delivered += 1;
    } catch {
      failed += 1;
      console.error("[cron/daily-ops-report] send error", chatId);
    }
  }
  return { delivered, failed };
}

async function run(request: Request) {
  if (!cronAuthOk(request)) {
    return Response.json({ ok: false, error: "Unauthorized" }, { status: 401 });
  }

  const now = new Date();

  if (!canDeliverDailyOpsReport()) {
    return Response.json({
      ok: false,
      error: "Delivery denied in this environment",
      limitation: OPS_REPORT_SCHEDULE_LIMITATION,
    }, { status: 403 });
  }

  const attempt = await beginDailyOpsReportAttempt(now);
  if (!attempt.ok) {
    return Response.json({
      ok: true,
      skipped: true,
      reason: attempt.reason,
      timezone: OPS_REPORT_TIMEZONE,
    });
  }

  try {
    const report = await buildDailyOpsReport();
    const { delivered, failed } = await sendReport(report);
    await markDailyOpsReportDelivered(now, delivered, failed);
    return Response.json({
      ok: failed === 0,
      delivered,
      failed,
      chars: report.length,
      mode: attempt.mode,
      stateKey: attempt.key,
      timezone: OPS_REPORT_TIMEZONE,
      // Not exactly-once: Telegram API ack only.
      deliveryGuarantee: "at-least-once-best-effort",
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Report failed";
    console.error("[cron/daily-ops-report]", message);
    // Definite build/config failures → failed (retryable). Ambiguous mid-send → ambiguous.
    if (/Не задан|denied|Redis/i.test(message)) {
      await markDailyOpsReportFailed(now, message);
    } else {
      await markDailyOpsReportAmbiguous(now, message);
    }
    return Response.json({
      ok: false,
      error: "Report failed",
      stateKey: attempt.key,
    }, { status: 502 });
  }
}

export async function GET(request: Request) {
  return run(request);
}

export async function POST(request: Request) {
  return run(request);
}
