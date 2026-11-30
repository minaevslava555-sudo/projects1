import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_OPS_AI_LIMITS,
  OPS_AI_LIMITS_PROPOSAL,
  validateOpsAiLimits,
} from "./ops-ai-limits";

test("validateOpsAiLimits accepts defaults and rejects invalid", () => {
  assert.equal(validateOpsAiLimits(undefined).ok, true);
  assert.equal(validateOpsAiLimits({ perAdminPerHour: 10 }).ok, true);
  assert.equal(validateOpsAiLimits({ perAdminPerHour: 0 }).ok, false);
  assert.equal(validateOpsAiLimits({ maxOutputTokens: 99999 }).ok, false);
  assert.equal(validateOpsAiLimits({ timeoutMs: -1 }).ok, false);
  assert.equal(validateOpsAiLimits({ perAdminPerDay: 5, perAdminPerHour: 30 }).ok, false);
});

test("defaults include daily caps and stay conservative", () => {
  assert.ok(DEFAULT_OPS_AI_LIMITS.perAdminPerHour <= 60);
  assert.ok(DEFAULT_OPS_AI_LIMITS.globalPerHour <= 200);
  assert.ok(DEFAULT_OPS_AI_LIMITS.perAdminPerDay >= DEFAULT_OPS_AI_LIMITS.perAdminPerHour);
  assert.ok(DEFAULT_OPS_AI_LIMITS.globalPerDay >= DEFAULT_OPS_AI_LIMITS.globalPerHour);
  assert.ok(DEFAULT_OPS_AI_LIMITS.maxOutputTokens <= 1000);
  assert.ok(DEFAULT_OPS_AI_LIMITS.maxHistoryMessages <= 12);
  assert.equal(OPS_AI_LIMITS_PROPOSAL.perAdminPerDay, 100);
});
