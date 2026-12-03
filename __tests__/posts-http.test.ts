import { describe, it, expect, vi } from "vitest";
import { ApiError } from "@/lib/integrations/http";
const getContext = vi.hoisted(() => vi.fn());
vi.mock("@/lib/workspace-access", () => ({
  getCurrentWorkspaceContext: getContext,
  canManageWorkspace: (role: string) => role === "ADMIN" || role === "OWNER",
}));
import { postsRequest, postBody } from "@/lib/posts/http";
import { retryAfterMs } from "@/lib/posts/retry-after";
describe("posts request boundary", () => {
  it("requires a session and owner or admin for mutations", async () => {
    const fn = vi.fn();
    getContext
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ role: "MEMBER" });
    expect((await postsRequest(false, fn)).status).toBe(401);
    expect((await postsRequest(true, fn)).status).toBe(403);
    expect(fn).not.toHaveBeenCalled();
  });
  it("rejects cross-origin writes and oversized JSON", async () => {
    expect(() =>
      postBody(
        new Request("https://local.test/api/posts", {
          headers: { origin: "https://other.test" },
        }),
      ),
    ).toThrow(ApiError);
    const request = new Request("https://local.test/api/posts", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "x".repeat(262145),
    });
    await expect(postBody(request)).rejects.toMatchObject({ status: 413 });
  });
  it("preserves absolute and relative provider retry times", () => {
    expect(retryAfterMs("12", 0)).toBe(12000);
    expect(retryAfterMs("Thu, 01 Jan 1970 00:00:12 GMT", 0)).toBe(12000);
    expect(retryAfterMs("n/a")).toBeUndefined();
  });
});
