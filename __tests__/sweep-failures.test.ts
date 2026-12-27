import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { create } = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock("@/lib/db/client", () => ({
  prisma: { operationalEvent: { create } },
}));

import {
  noteSweepFailure,
  writeSweepFailures,
} from "@/lib/polling/sweep-failures";

const MINUTE = 60_000;

function fail(error: string, campaignId = "c1", accountId = "a1") {
  noteSweepFailure({
    workspaceId: "w1",
    accountId,
    username: "sample",
    campaignId,
    error,
  });
}
const payloads = () => create.mock.calls.map(([arg]) => arg.data.payload);

beforeEach(() => {
  vi.useFakeTimers();
  create.mockReset().mockResolvedValue({});
});
afterEach(async () => {
  // Empty the module's groups: write what is pending, then let them expire.
  await writeSweepFailures({ force: true });
  await writeSweepFailures({ force: true });
  vi.useRealTimers();
});

it("writes a new failure at once, then its repeats once an hour with a full count", async () => {
  for (let sweep = 0; sweep <= 12; sweep++) {
    fail("Comments 18000000000000001: HTTP 429", "c1");
    fail("Comments 18000000000000002: HTTP 429", "c2");
    await writeSweepFailures();
    vi.advanceTimersByTime(5 * MINUTE);
  }
  expect(payloads()).toMatchObject([
    { failures: 2, campaignIds: ["c1", "c2"] },
    { failures: 24, campaignIds: ["c1", "c2"] },
  ]);
});

it("keeps different errors and different accounts apart", async () => {
  fail("Comments 1: HTTP 429");
  fail("Comments 1: HTTP 401");
  fail("Comments 1: HTTP 429", "c1", "a2");
  await writeSweepFailures();
  expect(create).toHaveBeenCalledTimes(3);
});

it("still reports the last repeats after the failure stops", async () => {
  fail("HTTP 429");
  await writeSweepFailures();
  fail("HTTP 429");
  await writeSweepFailures();
  expect(create).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(60 * MINUTE);
  await writeSweepFailures();
  expect(payloads()[1]).toMatchObject({ failures: 1 });
});

it("keeps the count when the write fails", async () => {
  create.mockRejectedValueOnce(new Error("database down"));
  fail("HTTP 429", "c1");
  await writeSweepFailures();
  fail("HTTP 429", "c2");
  await writeSweepFailures();
  expect(payloads()[1]).toMatchObject({
    failures: 2,
    campaignIds: ["c1", "c2"],
  });
});

it("writes pending repeats on shutdown", async () => {
  fail("HTTP 429");
  await writeSweepFailures();
  fail("HTTP 429");
  await writeSweepFailures({ force: true });
  expect(create).toHaveBeenCalledTimes(2);
});
