import { randomBytes } from "node:crypto";
import { Queue } from "bullmq";
import Redis from "ioredis";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const url = process.env.TEST_REDIS_URL;
const runs = vi.hoisted(() => ({ fn: vi.fn() }));
vi.mock("@/lib/provider-data/refresh", () => ({ runRefresh: runs.fn }));
if (url) process.env.REDIS_URL = url;

import { getRedisConnection } from "../lib/queue/client";
import { reserveRefreshBudget } from "../lib/provider-data/budget";
import { takeZernioCalls } from "../lib/zernio/rate-window";
import { REFRESH_QUEUE, requestRefresh } from "../lib/provider-data/queue";
import type { SnapshotRef } from "../lib/provider-data/store";
import { startRefreshWorker } from "../lib/provider-data/worker";

const account = randomBytes(6).toString("hex");
const ref: SnapshotRef = { workspaceId: "w", socialAccountId: account, kind: "thread", key: "aWdf:odd/id=" };
const zernio = () => ({
  provider: "ZERNIO" as const, apiKey: randomBytes(8).toString("hex"), accountId: "a", instagramId: "i",
});

describe.skipIf(!url)("refresh queue and budget on real Redis", () => {
  let queue: Queue;
  let connection: Redis;
  beforeAll(() => {
    connection = new Redis(url!, { maxRetriesPerRequest: null });
    queue = new Queue(REFRESH_QUEUE, { connection });
  });
  afterAll(async () => {
    await queue?.close();
    await connection?.quit();
    if (url) await getRedisConnection().quit();
  });

  it("runs one refresh for many requests, and none in the automations' queue", async () => {
    let finish!: () => void;
    runs.fn.mockImplementationOnce(() => new Promise<null>((resolve) => (finish = () => resolve(null))));
    await Promise.all(Array.from({ length: 20 }, () => requestRefresh(ref)));
    expect(await queue.getJobCountByTypes("wait", "prioritized", "active")).toBe(1);
    expect(REFRESH_QUEUE).not.toBe("dm-processing");

    const worker = startRefreshWorker();
    await vi.waitFor(() => expect(runs.fn).toHaveBeenCalledTimes(1), 5_000);
    await requestRefresh(ref); // Asked again while it runs.
    finish();
    await vi.waitFor(async () => expect(await queue.getActiveCount()).toBe(0), 5_000);
    expect(runs.fn).toHaveBeenCalledTimes(1);

    // Postponed by the budget: retried at the given time as the same job.
    const retryAt = Date.now() + 700;
    runs.fn.mockResolvedValueOnce(new Date(retryAt)).mockResolvedValue(null);
    await requestRefresh(ref);
    await vi.waitFor(async () => expect(await queue.getDelayedCount()).toBe(1), 5_000);
    await requestRefresh(ref);
    expect(runs.fn).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(runs.fn).toHaveBeenCalledTimes(3), 5_000);
    expect(Date.now()).toBeGreaterThanOrEqual(retryAt);
    await worker.close();
  }, 20_000);

  it("caps refreshes per API key and minute, also with many at once", async () => {
    const [one, other] = [zernio(), zernio()];
    const now = Date.now();
    const answers = await Promise.all(
      Array.from({ length: 50 }, () => reserveRefreshBudget(one, { main: 1 }, now))
    );
    expect(answers.filter((a) => a === null)).toHaveLength(20);
    expect(answers.find((a) => a)!.getTime()).toBeGreaterThan(now);
    expect(await reserveRefreshBudget(other, { main: 1 }, now)).toBeNull();
    expect(await reserveRefreshBudget(one, { main: 1 }, now + 60_000)).toBeNull();
  });

  it("reserves an overview whole or not at all", async () => {
    const context = zernio();
    const now = Date.now();
    const cost = { main: 2, analytics: 25 };
    expect(await reserveRefreshBudget(context, cost, now)).toBeNull();
    expect(await reserveRefreshBudget(context, cost, now)).toBeInstanceOf(Date);
    // The refused one took nothing from the inbox's share.
    const inbox = await Promise.all(
      Array.from({ length: 20 }, () => reserveRefreshBudget(context, { main: 1 }, now))
    );
    expect(inbox.filter((a) => a === null)).toHaveLength(18);
  });

  it("holds the comment sweep and page refreshes together to half the limit", async () => {
    const context = zernio();
    const now = Date.now();
    const sweep = (finishing: boolean) =>
      takeZernioCalls({ apiKey: context.apiKey, purpose: "comment-sweep", main: 1, share: 0.5, finishing, now });
    const answers = await Promise.all(
      Array.from({ length: 60 }, (_, i) =>
        i % 2 ? sweep(i % 4 === 1) : reserveRefreshBudget(context, { main: 1 }, now)
      )
    );
    expect(answers.filter((a) => a === null)).toHaveLength(30);
    expect(await sweep(true)).toBeInstanceOf(Date);
  });
});
