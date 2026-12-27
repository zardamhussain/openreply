import { beforeEach, expect, it, vi } from "vitest";

const { findMany } = vi.hoisted(() => ({ findMany: vi.fn() }));
vi.mock("@/lib/auth", () => ({ getCurrentWorkspaceId: async () => "w1" }));
vi.mock("@/lib/db/client", () => ({ prisma: { socialAccount: { findMany } } }));

import { GET } from "@/app/api/instagram/accounts/route";
import { pickInboxAccount } from "@/lib/inbox-account";

const account = (id: string) => ({ id, username: id, platformUserId: id, name: null });
// Uses the real response, so renaming a field in the route fails here.
const response = async () => (await (await GET()).json()).data;

beforeEach(() => {
  findMany.mockResolvedValue([account("newest"), account("older")]);
});

it("opens the newest account when none was used before", async () => {
  expect(pickInboxAccount(await response(), "")).toBe("newest");
});

it("keeps the account used last", async () => {
  expect(pickInboxAccount(await response(), "older")).toBe("older");
});

it("falls back when the last account was disconnected", async () => {
  expect(pickInboxAccount(await response(), "gone")).toBe("newest");
});

it("selects nothing without accounts", async () => {
  findMany.mockResolvedValue([]);
  expect(pickInboxAccount(await response(), "gone")).toBe("");
});
