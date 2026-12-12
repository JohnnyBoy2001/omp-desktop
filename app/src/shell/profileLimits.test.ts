// Unit tests of the New session dialog's usage-limit selection: `npm test` in app/ (node --test; profileLimits.ts is pure).
import assert from "node:assert/strict";
import { test } from "node:test";
import type { AccountUsage, UsageAccountsResult } from "../host/types";
import { profileLimits } from "./profileLimits.ts";

const account = (provider: string, fiveHour: number | null, sevenDay: number | null): AccountUsage => ({
  provider,
  label: `${provider}@example.com`,
  email: `${provider}@example.com`,
  accountId: null,
  credential: null,
  fetchedAt: 1,
  disabled: null,
  fiveHour: fiveHour === null ? null : { usedPercent: fiveHour, resetsAt: null },
  sevenDay: sevenDay === null ? null : { usedPercent: sevenDay, resetsAt: null },
  balances: [],
});

const result: UsageAccountsResult = {
  generatedAt: 1,
  profiles: [
    { profile: "default", error: null, accounts: [account("anthropic", 42, null), account("github-copilot", null, null)] },
    { profile: "work", error: null, accounts: [account("openai-codex", null, 60)] },
    { profile: "copilot", error: null, accounts: [account("github-copilot", null, null)] },
    { profile: "broken", error: "omp usage timed out after 45 s", accounts: [] },
  ],
};

test("a profile with one limited account shows all its accounts", () => {
  assert.deepEqual(
    profileLimits(result, "default")?.map((a) => a.provider),
    ["anthropic", "github-copilot"],
  );
  assert.deepEqual(
    profileLimits(result, "work")?.map((a) => a.provider),
    ["openai-codex"],
  );
});

test("nothing shows without a 5-hour or 7-day limit, a result, or the profile", () => {
  assert.equal(profileLimits(result, "copilot"), null);
  assert.equal(profileLimits(result, "broken"), null);
  assert.equal(profileLimits(result, "missing"), null);
  assert.equal(profileLimits(null, "default"), null);
});
