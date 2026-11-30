import assert from "node:assert/strict";
import { test } from "node:test";
import {
  adminChatIdsFromEnv,
  isEnvTelegramAdmin,
  isPrivateTelegramChat,
  isTelegramPublicAiEnabled,
  normalizeTelegramChatId,
  proposedRolePermissionMatrix,
  requireEnvTelegramAdmin,
  requireOpsAdminActor,
  type TelegramAdminEnv,
} from "./telegram-admin";

test("adminChatIdsFromEnv parses comma-separated ids", () => {
  const env: TelegramAdminEnv = { TELEGRAM_ADMIN_CHAT_ID: "1, 2,3" };
  assert.deepEqual(adminChatIdsFromEnv(env), ["1", "2", "3"]);
  assert.deepEqual(adminChatIdsFromEnv({}), []);
});

test("isEnvTelegramAdmin matches allowlist only", () => {
  const env: TelegramAdminEnv = { TELEGRAM_ADMIN_CHAT_ID: "100,200" };
  assert.equal(isEnvTelegramAdmin(100, env), true);
  assert.equal(isEnvTelegramAdmin("200", env), true);
  assert.equal(isEnvTelegramAdmin(300, env), false);
});

test("isTelegramPublicAiEnabled is fail-closed unless exactly 1", () => {
  assert.equal(isTelegramPublicAiEnabled({}), false);
  assert.equal(isTelegramPublicAiEnabled({ TELEGRAM_PUBLIC_AI_ENABLED: undefined }), false);
  assert.equal(isTelegramPublicAiEnabled({ TELEGRAM_PUBLIC_AI_ENABLED: "" }), false);
  assert.equal(isTelegramPublicAiEnabled({ TELEGRAM_PUBLIC_AI_ENABLED: "0" }), false);
  assert.equal(isTelegramPublicAiEnabled({ TELEGRAM_PUBLIC_AI_ENABLED: "true" }), false);
  assert.equal(isTelegramPublicAiEnabled({ TELEGRAM_PUBLIC_AI_ENABLED: "yes" }), false);
  assert.equal(isTelegramPublicAiEnabled({ TELEGRAM_PUBLIC_AI_ENABLED: "TRUE" }), false);
  assert.equal(isTelegramPublicAiEnabled({ TELEGRAM_PUBLIC_AI_ENABLED: " 1" }), false);
  assert.equal(isTelegramPublicAiEnabled({ TELEGRAM_PUBLIC_AI_ENABLED: "1 " }), false);
  assert.equal(isTelegramPublicAiEnabled({ TELEGRAM_PUBLIC_AI_ENABLED: "1" }), true);
});

test("non-admin is denied when public AI is disabled", () => {
  const env: TelegramAdminEnv = {
    TELEGRAM_ADMIN_CHAT_ID: "42",
    TELEGRAM_PUBLIC_AI_ENABLED: "0",
  };
  assert.equal(isEnvTelegramAdmin(99, env), false);
  assert.equal(isTelegramPublicAiEnabled(env), false);
});

test("admin allowlist still works when public AI is disabled", () => {
  const env: TelegramAdminEnv = {
    TELEGRAM_ADMIN_CHAT_ID: "42",
    TELEGRAM_PUBLIC_AI_ENABLED: "0",
  };
  assert.equal(isEnvTelegramAdmin(42, env), true);
  assert.equal(isTelegramPublicAiEnabled(env), false);
});

test("requireEnvTelegramAdmin throws for strangers", () => {
  const env: TelegramAdminEnv = { TELEGRAM_ADMIN_CHAT_ID: "42" };
  assert.doesNotThrow(() => requireEnvTelegramAdmin(42, env));
  assert.throws(() => requireEnvTelegramAdmin(1, env), /прав/);
});

test("normalizeTelegramChatId stringifies", () => {
  assert.equal(normalizeTelegramChatId(55), "55");
  assert.equal(normalizeTelegramChatId(" 9 "), "9");
});

test("private chat required for ops actor", async () => {
  const env: TelegramAdminEnv = { TELEGRAM_ADMIN_CHAT_ID: "42" };
  assert.equal(isPrivateTelegramChat("private"), true);
  assert.equal(isPrivateTelegramChat("group"), false);
  await assert.rejects(
    () =>
      requireOpsAdminActor(
        { userId: 42, chatId: 42, chatType: "group" },
        env,
      ),
    /личном чате/,
  );
  await assert.rejects(
    () =>
      requireOpsAdminActor(
        { userId: 99, chatId: 99, chatType: "private" },
        env,
      ),
    /прав/,
  );
  await assert.doesNotReject(() =>
    requireOpsAdminActor(
      { userId: 42, chatId: 42, chatType: "private" },
      env,
    ),
  );
});

test("user/chat mismatch is rejected", async () => {
  const env: TelegramAdminEnv = { TELEGRAM_ADMIN_CHAT_ID: "42" };
  await assert.rejects(
    () =>
      requireOpsAdminActor(
        { userId: 42, chatId: 999, chatType: "private" },
        env,
      ),
    /прав/,
  );
});

test("proposedRolePermissionMatrix documents manager deferral", () => {
  const text = proposedRolePermissionMatrix();
  assert.match(text, /manager: deferred/i);
  assert.match(text, /staff\.role=admin only/i);
});
