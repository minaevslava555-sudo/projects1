import assert from "node:assert/strict";
import { test } from "node:test";
import { chatFileId } from "./types";

test("chatFileId accepts telegram, web, and ops ids", () => {
  assert.equal(chatFileId(123), "123");
  assert.equal(chatFileId("-99"), "-99");
  assert.equal(
    chatFileId("web-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"),
    "web-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
  );
  assert.equal(chatFileId("ops-42"), "ops-42");
  assert.equal(chatFileId("ops--7"), "ops--7");
});

test("chatFileId rejects garbage", () => {
  assert.throws(() => chatFileId("ops"), /Некорректный/);
  assert.throws(() => chatFileId("admin-1"), /Некорректный/);
});
