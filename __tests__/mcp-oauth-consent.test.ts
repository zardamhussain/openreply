import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ client: vi.fn(), context: vi.fn(), issue: vi.fn() }));
vi.mock("@/lib/db/client", () => ({ prisma: { mcpOAuthClient: { findUnique: mocks.client } } }));
vi.mock("@/lib/workspace-access", () => ({
  getCurrentWorkspaceContext: mocks.context,
  canManageWorkspace: (role: string) => role === "OWNER" || role === "ADMIN",
}));
vi.mock("@/lib/integrations/oauth-tokens", () => ({ createAuthorizationCode: mocks.issue }));
import { GET, POST } from "@/app/oauth/authorize/route";

const issuer = "https://openreply.test";
const callback = "https://client.test/oauth?from=mcp";
const challenge = "A".repeat(43);
const workspace = { userId: "alice", workspaceId: "studio", workspace: { name: "Studio" }, role: "MEMBER" };
function requestUrl() {
  const url = new URL("/oauth/authorize", issuer);
  url.search = new URLSearchParams({
    client_id: "client", redirect_uri: callback, response_type: "code", resource: issuer + "/api/mcp",
    scope: "campaigns:read", code_challenge: challenge, code_challenge_method: "S256", state: "a b&c",
  }).toString();
  return url;
}
async function consentForm(url: URL) {
  const response = await GET(new Request(url));
  expect(response.status).toBe(200);
  const html = await response.text();
  expect(html).toContain("Studio");
  expect(html).toContain("&lt;Client&gt;");
  const form = new URLSearchParams();
  for (const name of ["proof", "expires"]) {
    form.set(name, html.match(new RegExp('name="' + name + '" value="([^"]+)"'))![1]);
  }
  return form;
}
function post(url: URL, form: URLSearchParams, origin = issuer) {
  return POST(new Request(url, { method: "POST", body: form, headers: { origin } }));
}

describe("MCP browser consent", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv("NEXTAUTH_SECRET", "test-secret");
    vi.stubEnv("NEXTAUTH_URL", issuer);
    mocks.context.mockResolvedValue(workspace);
    mocks.client.mockResolvedValue({ name: "<Client>", redirectUris: [callback] });
    mocks.issue.mockResolvedValue("issued-code");
  });

  it("sends signed-out users to email sign-in with the complete authorization request", async () => {
    mocks.context.mockResolvedValue(null);
    const url = requestUrl();
    const response = await GET(new Request(url));
    const location = new URL(response.headers.get("location")!);
    expect(location.pathname).toBe("/login");
    expect(location.searchParams.get("callbackUrl")).toBe(url.pathname + url.search);
  });

  it("preserves the browser origin for the consent form POST", async () => {
    const response = await GET(new Request(requestUrl()));
    expect(response.headers.get("referrer-policy")).toBe("same-origin");
  });

  it("issues a bound code only after explicit consent", async () => {
    const url = requestUrl();
    const form = await consentForm(url);
    expect(mocks.issue).not.toHaveBeenCalled();
    form.set("decision", "allow");
    const response = await post(url, form);
    const location = new URL(response.headers.get("location")!);
    expect(Object.fromEntries(location.searchParams)).toEqual({ from: "mcp", code: "issued-code", iss: issuer, state: "a b&c" });
    expect(mocks.issue).toHaveBeenCalledWith({ userId: "alice", workspaceId: "studio", clientId: "client",
      redirectUri: callback, resource: issuer + "/api/mcp", scopes: ["campaigns:read"], codeChallenge: challenge });
  });

  it("returns access_denied with state and issuer on denial", async () => {
    const url = requestUrl();
    const form = await consentForm(url);
    form.set("decision", "deny");
    const response = await post(url, form);
    const location = new URL(response.headers.get("location")!);
    expect(Object.fromEntries(location.searchParams)).toEqual({ from: "mcp", error: "access_denied", state: "a b&c", iss: issuer });
    expect(mocks.issue).not.toHaveBeenCalled();
  });

  it("rejects changed requests, changed workspace, changed user, and cross-origin submissions", async () => {
    const url = requestUrl();
    const form = await consentForm(url);
    form.set("decision", "allow");
    expect((await post(url, form, "https://client.test")).status).toBe(403);
    mocks.context.mockResolvedValueOnce({ ...workspace, workspaceId: "other" });
    expect((await post(url, form)).status).toBe(403);
    mocks.context.mockResolvedValueOnce({ ...workspace, userId: "bob" });
    expect((await post(url, form)).status).toBe(403);
    url.searchParams.set("code_challenge", "B".repeat(43));
    expect((await post(url, form)).status).toBe(403);
    expect(mocks.issue).not.toHaveBeenCalled();
  });

  it("rejects an unregistered callback locally", async () => {
    const url = requestUrl();
    url.searchParams.set("redirect_uri", callback + "2");
    const response = await GET(new Request(url));
    expect(response.status).toBe(400);
    expect(response.headers.get("location")).toBeNull();
  });

  it.each([
    ["response_type", "token", "unsupported_response_type"], ["scope", "campaigns:write", "invalid_scope"],
    ["resource", "https://other.test/api/mcp", "invalid_target"], ["code_challenge_method", "plain", "invalid_request"],
    ["code_challenge", "", "invalid_request"],
  ])("rejects invalid %s", async (key, value, error) => {
    const url = requestUrl();
    url.searchParams.set(key, value);
    const response = await GET(new Request(url));
    expect(new URL(response.headers.get("location")!).searchParams.get("error")).toBe(error);
    expect(mocks.issue).not.toHaveBeenCalled();
  });

  it("denies posts:write for members and allows it for admins", async () => {
    const url = requestUrl();
    url.searchParams.set("scope", "campaigns:read posts:read posts:write");
    const denied = await GET(new Request(url));
    expect(new URL(denied.headers.get("location")!).searchParams.get("error")).toBe("access_denied");

    mocks.context.mockResolvedValue({ ...workspace, role: "ADMIN" });
    const form = await consentForm(url);
    form.set("decision", "allow");
    const allowed = await post(url, form);
    expect(new URL(allowed.headers.get("location")!).searchParams.get("code")).toBe("issued-code");
    expect(mocks.issue).toHaveBeenCalledWith(expect.objectContaining({
      scopes: ["campaigns:read", "posts:read", "posts:write"],
    }));
  });
});
