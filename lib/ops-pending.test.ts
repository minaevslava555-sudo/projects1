import assert from "node:assert/strict";
import { test } from "node:test";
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
  releaseOpsPending,
  setOpsPending,
  type OpsPendingDeps,
  type OpsPendingRecord,
} from "./ops-pending";

function memoryRedis(): {
  store: Map<string, string>;
  deps: OpsPendingDeps;
} {
  const store = new Map<string, string>();
  const pxExpiry = new Map<string, number>();
  const deps: OpsPendingDeps = {
    redisCreds: () => ({ url: "memory", token: "t" }),
    redisRequired: () => false,
    redisCommand: async (command) => {
      const op = String(command[0]).toUpperCase();
      const now = Date.now();
      for (const [k, exp] of pxExpiry) {
        if (exp <= now) {
          store.delete(k);
          pxExpiry.delete(k);
        }
      }
      if (op === "SET") {
        const key = String(command[1]);
        const value = String(command[2]);
        const flags = command.slice(3).map(String);
        const nx = flags.includes("NX");
        const keepttl = flags.includes("KEEPTTL");
        const exIdx = flags.indexOf("EX");
        const pxIdx = flags.indexOf("PX");
        if (nx && store.has(key)) return null;
        store.set(key, value);
        if (pxIdx >= 0) {
          pxExpiry.set(key, now + Number(flags[pxIdx + 1]));
        } else if (exIdx >= 0) {
          pxExpiry.set(key, now + Number(flags[exIdx + 1]) * 1000);
        } else if (!keepttl) {
          pxExpiry.delete(key);
        }
        return "OK";
      }
      if (op === "GET") {
        return store.get(String(command[1])) ?? null;
      }
      if (op === "DEL") {
        store.delete(String(command[1]));
        pxExpiry.delete(String(command[1]));
        return 1;
      }
      if (op === "EVAL") {
        const script = String(command[1]);
        if (script.includes("PX")) {
          // CLAIM_LUA
          const tokKey = String(command[3]);
          const leaseKey = String(command[4]);
          const raw = store.get(tokKey);
          if (!raw) return null;
          if (store.has(leaseKey)) return "busy";
          store.set(leaseKey, "1");
          pxExpiry.set(leaseKey, now + Number(command[6]));
          return raw;
        }
        // CONSUME_LUA
        const key = String(command[3]);
        const expected = String(command[4]);
        const current = store.get(key);
        if (current === expected) {
          store.delete(key);
          return 1;
        }
        return 0;
      }
      throw new Error(`unsupported ${op}`);
    },
  };
  return { store, deps };
}

function baseRecord(
  overrides: Partial<OpsPendingRecord> = {},
): Omit<
  OpsPendingRecord,
  "env" | "createdAt" | "expiresAt" | "chatId" | "lifecycle" | "operationKey"
> & { operationKey?: string } {
  return {
    token: createOpsPendingToken(),
    kind: "confirm_cancel",
    adminChatId: "42",
    orderId: "11111111-1111-4111-8111-111111111111",
    expectedStatus: "new",
    ...overrides,
  };
}

test("set/get pending isolates by chat and survives across handler instances", async () => {
  const shared = memoryRedis();
  await setOpsPending(42, baseRecord({ token: "aaaaaaaaaaaaaaaa" }), shared.deps);
  const again = await getOpsPending(42, shared.deps);
  assert.ok(again);
  assert.equal(again!.token, "aaaaaaaaaaaaaaaa");
  assert.equal(again!.adminChatId, "42");
  assert.equal(again!.operationKey, "op:aaaaaaaaaaaaaaaa");
  assert.equal(again!.lifecycle, "open");
  assert.equal(await getOpsPending(99, shared.deps), null);
});

test("consume is atomic — duplicate consume fails", async () => {
  const { deps } = memoryRedis();
  const record = await setOpsPending(7, baseRecord({ token: "bbbbbbbbbbbbbbbb" }), deps);
  assert.equal(await consumeOpsPending(7, record, deps), true);
  assert.equal(await consumeOpsPending(7, record, deps), false);
  assert.equal(await getOpsPending(7, deps), null);
});

test("claim → complete reconciles duplicate claim via done marker", async () => {
  const { deps } = memoryRedis();
  const record = await setOpsPending(
    11,
    baseRecord({ token: "ffffffffeeeeeeee", kind: "confirm_status" }),
    deps,
  );
  const first = await claimOpsPending(11, record, deps);
  assert.equal(first.ok, true);
  if (!first.ok) return;
  assert.equal(first.pending.lifecycle, "processing");
  assert.equal(first.pending.operationKey, record.operationKey);

  const busy = await claimOpsPending(11, record, deps);
  assert.equal(busy.ok, false);

  await completeOpsPending(first.pending, JSON.stringify({ orderId: record.orderId }), deps);
  const again = await claimOpsPending(11, record, deps);
  assert.equal(again.ok, true);
  if (!again.ok) return;
  assert.equal(again.reconciled, true);
});

test("release after definite failure allows retry with same operationKey", async () => {
  const { deps } = memoryRedis();
  const record = await setOpsPending(
    12,
    baseRecord({ token: "1122334455667788" }),
    deps,
  );
  const claim = await claimOpsPending(12, record, deps);
  assert.ok(claim.ok);
  if (!claim.ok) return;
  await releaseOpsPending(claim.pending, deps);
  const retry = await claimOpsPending(12, claim.pending, deps);
  assert.ok(retry.ok);
  if (!retry.ok) return;
  assert.equal(retry.pending.operationKey, record.operationKey);
  assert.equal(retry.reconciled, undefined);
});

test("expired pending is cleared on read", async () => {
  const { deps } = memoryRedis();
  const past = new Date("2020-01-01T00:00:00Z");
  await setOpsPending(8, baseRecord({ token: "cccccccccccccccc" }), {
    ...deps,
    now: () => past,
  });
  const got = await getOpsPending(8, {
    ...deps,
    now: () => new Date("2030-01-01T00:00:00Z"),
  });
  assert.equal(got, null);
});

test("token lookup rejects forged tokens", async () => {
  const { deps } = memoryRedis();
  await setOpsPending(1, baseRecord({ token: "dddddddddddddddd" }), deps);
  assert.equal(await getOpsPendingByToken("0000000000000000", deps), null);
  assert.equal(await getOpsPendingByToken("not-hex", deps), null);
  const ok = await getOpsPendingByToken("dddddddddddddddd", deps);
  assert.ok(ok);
});

test("clear cancels pending operation", async () => {
  const { deps } = memoryRedis();
  await setOpsPending(3, baseRecord({ token: "eeeeeeeeeeeeeeee" }), deps);
  await clearOpsPending(3, deps);
  assert.equal(await getOpsPending(3, deps), null);
  assert.equal(await getOpsPendingByToken("eeeeeeeeeeeeeeee", deps), null);
});

test("storage availability reflects redis creds", () => {
  assert.equal(
    isOpsPendingStorageAvailable({
      redisCreds: () => null,
      redisRequired: () => false,
      redisCommand: async () => null,
    }),
    false,
  );
});

test("setOpsPending fails closed without Redis", async () => {
  await assert.rejects(
    () =>
      setOpsPending(1, baseRecord(), {
        redisCreds: () => null,
        redisRequired: () => true,
        redisCommand: async () => null,
      }),
    /нет Redis/,
  );
});

test("classifyOpsMutationError distinguishes definite vs ambiguous", () => {
  assert.equal(classifyOpsMutationError(new Error("stale status")), "definite");
  assert.equal(classifyOpsMutationError(new Error("Конфликт расписания")), "definite");
  assert.equal(classifyOpsMutationError(new Error("timeout")), "ambiguous");
  assert.equal(classifyOpsMutationError(new Error("Пустой ответ RPC")), "ambiguous");
});
