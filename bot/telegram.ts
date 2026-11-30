import { createHash } from "crypto";
import { Bot } from "grammy";
import {
  clearChatHistory,
  getAgentConfig,
  getChatHistory,
  saveChatHistory,
} from "../lib/agent-store";
import { askAgent } from "../lib/openai-agent";
import {
  adminChatIdsFromEnv as adminChatIdsFromEnvShared,
  isTelegramAdmin,
  isTelegramPublicAiEnabled,
  type OpsActor,
} from "../lib/telegram-admin";
import {
  shouldHandleTelegramUpdates,
  shouldRegisterTelegramWebhook,
  shouldStartTelegramPolling,
} from "../lib/telegram-runtime";
import {
  clearEphemeralMessages,
  showAskMenu,
  showHomeMenu,
  showServiceMenu,
  trackEphemeralMessages,
} from "./menu";
import {
  clearOpsPending,
  handleOpsCallback,
  handleOpsText,
  resetOpsAi,
  setOpsPendingAi,
} from "./ops/handlers";
import { showOpsHomeMenu } from "./ops/menu";

const TELEGRAM_LIMIT = 4000;

type GlobalPoll = typeof globalThis & {
  __telegramPolling?: Promise<void>;
};

type TelegramFetch = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response>;

/** Test-only seam: grammy uses a Node fetch shim, not globalThis.fetch. */
let telegramFetchOverride: TelegramFetch | undefined;

export function setTelegramFetchForTests(fetchImpl?: TelegramFetch) {
  telegramFetchOverride = fetchImpl;
}

function createBot(token: string) {
  if (telegramFetchOverride) {
    return new Bot(token, { client: { fetch: telegramFetchOverride } });
  }
  return new Bot(token);
}

export function telegramWebhookSecret(token = process.env.TOKEN_TELEGRAM ?? "") {
  return createHash("sha256").update(`telegram-webhook:${token}`).digest("hex").slice(0, 32);
}

export function publicAppUrl() {
  const explicit = process.env.TELEGRAM_WEBHOOK_URL?.trim();
  if (explicit) return explicit.replace(/\/$/, "");
  const host = process.env.VERCEL_PROJECT_PRODUCTION_URL || process.env.VERCEL_URL;
  if (!host) return null;
  return `https://${host.replace(/^https?:\/\//, "")}`;
}

export function adminChatIdsFromEnv() {
  return adminChatIdsFromEnvShared();
}

/** Отправка текста через того же бота (TOKEN_TELEGRAM → bot.api.sendMessage). */
export async function sendTelegramMessage(chatId: number | string, text: string) {
  if (!shouldHandleTelegramUpdates()) return;

  const token = process.env.TOKEN_TELEGRAM?.trim();
  if (!token) throw new Error("Не задан TOKEN_TELEGRAM");
  const bot = createBot(token);
  await bot.api.sendMessage(chatId, text, {
    link_preview_options: { is_disabled: true },
  });
}

export function createTelegramBot(token = process.env.TOKEN_TELEGRAM) {
  if (!token) throw new Error("Не задан TOKEN_TELEGRAM");

  const bot = createBot(token);

  async function sendEphemeral(chatId: number, text: string) {
    const ids: number[] = [];
    for (let i = 0; i < text.length; i += TELEGRAM_LIMIT) {
      const sent = await bot.api.sendMessage(chatId, text.slice(i, i + TELEGRAM_LIMIT));
      ids.push(sent.message_id);
    }
    await trackEphemeralMessages(chatId, ids);
  }

  async function denyPublic(chatId: number, userId?: number) {
    const id = userId ?? chatId;
    await bot.api.sendMessage(
      chatId,
      "Бот HAVENLY сейчас доступен только команде. Ваш user id: " +
        `${id}. Добавьте его в TELEGRAM_ADMIN_CHAT_ID или projects1_staff (role=admin).`,
    );
  }

  function actorFromCtx(ctx: {
    chat?: { id: number; type?: string } | undefined;
    from?: { id: number } | undefined;
  }): OpsActor | null {
    if (!ctx.chat || !ctx.from) return null;
    return {
      userId: ctx.from.id,
      chatId: ctx.chat.id,
      chatType: ctx.chat.type,
    };
  }

  bot.command("start", async (ctx) => {
    if (!ctx.chat || !ctx.from) return;
    const chatId = ctx.chat.id;
    const userId = ctx.from.id;
    if (await isTelegramAdmin(userId)) {
      if (ctx.chat.type !== "private") {
        await ctx.reply("Ops доступен только в личном чате с ботом.");
        return;
      }
      await clearOpsPending(chatId).catch(() => undefined);
      await showOpsHomeMenu(bot.api, chatId);
      return;
    }
    if (!isTelegramPublicAiEnabled()) {
      await denyPublic(chatId, userId);
      return;
    }
    await showHomeMenu(bot.api, chatId);
  });

  bot.command("ops", async (ctx) => {
    if (!ctx.chat || !ctx.from) return;
    const chatId = ctx.chat.id;
    const userId = ctx.from.id;
    if (ctx.chat.type !== "private") {
      await ctx.reply("Ops доступен только в личном чате с ботом.");
      return;
    }
    if (!(await isTelegramAdmin(userId))) {
      await ctx.reply("Недостаточно прав.");
      return;
    }
    await clearOpsPending(chatId).catch(() => undefined);
    await showOpsHomeMenu(bot.api, chatId);
  });

  bot.command("myid", async (ctx) => {
    if (!ctx.chat || !ctx.from) return;
    await ctx.reply(
      `Ваш user id: ${ctx.from.id}\nchat id: ${ctx.chat.id}\nДобавьте user id в TELEGRAM_ADMIN_CHAT_ID для уведомлений и ops-панели.`,
    );
  });

  bot.command("reset", async (ctx) => {
    if (!ctx.chat || !ctx.from) return;
    const chatId = ctx.chat.id;
    const userId = ctx.from.id;
    if (await isTelegramAdmin(userId)) {
      if (ctx.chat.type !== "private") {
        await ctx.reply("Ops доступен только в личном чате с ботом.");
        return;
      }
      await resetOpsAi(chatId, userId);
      await clearChatHistory(chatId);
      await clearEphemeralMessages(bot.api, chatId);
      await showOpsHomeMenu(bot.api, chatId);
      return;
    }
    if (!isTelegramPublicAiEnabled()) {
      await denyPublic(chatId, userId);
      return;
    }
    await clearChatHistory(chatId);
    await clearEphemeralMessages(bot.api, chatId);
    await showHomeMenu(bot.api, chatId);
  });

  bot.on("callback_query:data", async (ctx) => {
    const chatId = ctx.chat?.id;
    const data = ctx.callbackQuery.data;
    const userId = ctx.from?.id;
    if (!chatId || !data || userId == null) {
      await ctx.answerCallbackQuery();
      return;
    }

    const answer = async (text?: string) => {
      if (text) await ctx.answerCallbackQuery({ text: text.slice(0, 180) });
      else await ctx.answerCallbackQuery();
    };

    const actor = actorFromCtx(ctx);

    try {
      if (data.startsWith("o:")) {
        if (!actor || !(await isTelegramAdmin(userId))) {
          await ctx.answerCallbackQuery({ text: "Недостаточно прав" });
          return;
        }
        await handleOpsCallback(bot.api, chatId, data, answer, actor);
        return;
      }

      // Customer menu callbacks
      if (!(await isTelegramAdmin(userId)) && !isTelegramPublicAiEnabled()) {
        await ctx.answerCallbackQuery({ text: "Недостаточно прав" });
        return;
      }

      if (data === "m:home") {
        if (await isTelegramAdmin(userId)) {
          await showHomeMenu(bot.api, chatId);
          await answer();
          return;
        }
        await showHomeMenu(bot.api, chatId);
        await answer();
        return;
      }

      if (data === "m:reset") {
        await clearChatHistory(chatId);
        if (await isTelegramAdmin(userId)) {
          await resetOpsAi(chatId, userId);
          await showOpsHomeMenu(bot.api, chatId);
        } else {
          await showHomeMenu(bot.api, chatId);
        }
        await answer("Диалог сброшен");
        return;
      }

      if (data === "m:ask") {
        await showAskMenu(bot.api, chatId);
        await answer();
        return;
      }

      if (data.startsWith("m:ask:")) {
        const slug = data.slice("m:ask:".length);
        await showAskMenu(bot.api, chatId, slug);
        await answer();
        return;
      }

      if (data.startsWith("m:svc:")) {
        const slug = data.slice("m:svc:".length);
        await showServiceMenu(bot.api, chatId, slug);
        await answer();
        return;
      }

      await answer("Неизвестный пункт");
    } catch (error) {
      const message = error instanceof Error ? error.message : "Ошибка меню";
      await ctx.answerCallbackQuery({ text: message.slice(0, 180) });
    }
  });

  bot.on("message:text", async (ctx) => {
    const text = ctx.message.text.trim();
    if (!text || text.startsWith("/")) return;
    const chatId = ctx.chat.id;
    const userId = ctx.from?.id;
    if (userId == null) return;
    const actor = actorFromCtx(ctx);
    if (!actor) return;

    if (await isTelegramAdmin(userId)) {
      const handled = await handleOpsText(bot.api, chatId, text, actor);
      if (handled) return;
      try {
        await setOpsPendingAi(actor);
        await handleOpsText(bot.api, chatId, text, actor);
      } catch (error) {
        const message = error instanceof Error ? error.message : "Не удалось ответить";
        await clearEphemeralMessages(bot.api, chatId);
        await sendEphemeral(chatId, `Не удалось ответить: ${message}`);
      }
      return;
    }

    if (!isTelegramPublicAiEnabled()) {
      await denyPublic(chatId);
      return;
    }

    await ctx.replyWithChatAction("typing");

    try {
      const [config, history] = await Promise.all([
        getAgentConfig(),
        getChatHistory(chatId),
      ]);
      const answer = await askAgent(config, history, text);
      const nextHistory = [
        ...history,
        { role: "user" as const, content: text },
        { role: "assistant" as const, content: answer },
      ];
      await saveChatHistory(chatId, nextHistory);
      await clearEphemeralMessages(bot.api, chatId);
      await sendEphemeral(chatId, answer);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Не удалось ответить";
      await clearEphemeralMessages(bot.api, chatId);
      await sendEphemeral(chatId, `Не удалось ответить: ${message}`);
    }
  });

  return bot;
}

export async function registerTelegramWebhook() {
  // Defense in depth: refuse Preview / disabled notify even if called directly.
  if (!shouldRegisterTelegramWebhook()) return null;

  const token = process.env.TOKEN_TELEGRAM;
  const origin = publicAppUrl();
  if (!token || !origin) return null;

  const bot = createBot(token);
  const url = `${origin}/api/telegram`;
  await bot.api.setWebhook(url, {
    secret_token: telegramWebhookSecret(token),
    drop_pending_updates: false,
  });
  return url;
}

export type TelegramPollingOptions = {
  /**
   * Optional seam for tests: replaces deleteWebhook + bot.start so suites never
   * open a real long-poll against Telegram.
   */
  runBot?: (bot: Bot) => Promise<void>;
};

export async function startTelegramPolling(options?: TelegramPollingOptions) {
  if (!shouldStartTelegramPolling()) return;

  const bot = createTelegramBot();
  if (options?.runBot) {
    await options.runBot(bot);
    return;
  }

  await bot.api.deleteWebhook({ drop_pending_updates: false });
  console.log("Telegram bot: long polling");
  await bot.start({
    onStart: (info) => {
      console.log(`Bot @${info.username} is running`);
    },
  });
}

export async function startTelegramChannel(options?: TelegramPollingOptions) {
  if (shouldRegisterTelegramWebhook()) {
    await registerTelegramWebhook();
    return;
  }

  if (!shouldStartTelegramPolling()) return;

  const state = globalThis as GlobalPoll;
  if (!state.__telegramPolling) {
    state.__telegramPolling = startTelegramPolling(options).catch((error: unknown) => {
      console.error(error);
    });
  }
}
