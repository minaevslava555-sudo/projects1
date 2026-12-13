import { config as loadEnv } from "dotenv";
import { shouldStartTelegramPolling } from "../lib/telegram-runtime";
import { startTelegramPolling } from "./telegram";

loadEnv({ path: ".env.local" });

if (!shouldStartTelegramPolling()) {
  console.log("Telegram inbound отключён");
  process.exit(0);
}

if (!process.env.TOKEN_TELEGRAM) {
  throw new Error("Не задан TOKEN_TELEGRAM");
}

startTelegramPolling().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
