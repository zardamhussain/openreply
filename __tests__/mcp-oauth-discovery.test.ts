import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as resource } from "@/app/.well-known/oauth-protected-resource/api/mcp/route";
import { GET as fallback } from "@/app/.well-known/oauth-protected-resource/route";
import { GET as issuer } from "@/app/.well-known/oauth-authorization-server/route";
import { POST } from "@/app/oauth/register/route";
import { mcpResourceMetadataUrl, redirectUriMatches } from "@/lib/integrations/oauth-metadata";

const tx = vi.hoisted(() => ({
  $queryRaw: vi.fn(), mcpOAuthClient: { count: vi.fn(), create: vi.fn() },
}));
vi.mock("@/lib/db/client", () => ({ prisma: {
  $transaction: (work: (transaction: typeof tx) => unknown) => work(tx),
} }));

function register(metadata: unknown) {
  return POST(new Request("https://other.example/oauth/register", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(metadata),
  }));
}

describe("MCP OAuth discovery and registration", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv("NEXTAUTH_URL", "https://reply.example/");
  });
  afterEach(() => vi.unstubAllEnvs());

  it("advertises canonical resource and PKCE endpoints from either discovery path", async () => {
    expect(mcpResourceMetadataUrl()).toBe("https://reply.example/.well-known/oauth-protected-resource/api/mcp");
    const metadata = await resource().json();
    expect(await fallback().json()).toEqual(metadata);
    expect(metadata).toMatchObject({ resource: "https://reply.example/api/mcp", authorization_servers: ["https://reply.example"], scopes_supported: ["campaigns:read", "posts:read", "posts:write"] });
    expect(await issuer().json()).toMatchObject({ issuer: "https://reply.example", registration_endpoint: "https://reply.example/oauth/register", code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"] });
  });

  it("creates and returns a public client registration", async () => {
    tx.mcpOAuthClient.count.mockResolvedValue(0);
    tx.mcpOAuthClient.create.mockImplementation(({ data }) => ({ ...data, id: "client", createdAt: new Date(0) }));
    const redirect = "http://127.0.0.1:4242/callback";
    const response = await register({ client_name: "Local tool", redirect_uris: [redirect], grant_types: ["authorization_code", "refresh_token"] });
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({
      client_id: "client", client_id_issued_at: 0, client_name: "Local tool",
      redirect_uris: [redirect], grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"], scope: "campaigns:read posts:read posts:write", token_endpoint_auth_method: "none",
    });
  });

  it.each(["http://client.example/cb", "javascript:alert(1)", "https://example.com/*", "https://user@client.example/cb", "https://example.com/cb#"])("rejects unsafe redirect %s", async uri => {
    const response = await register({ redirect_uris: [uri] });
    expect(await response.json()).toEqual({ error: "invalid_redirect_uri" });
    expect(tx.mcpOAuthClient.create).not.toHaveBeenCalled();
  });

  it("allows only loopback port variation", () => {
    expect(redirectUriMatches(["http://[::1]:80/cb?a=1"], "http://[::1]:9123/cb?a=1")).toBe(true);
    expect(redirectUriMatches(["http://localhost/cb"], "http://localhost:80/x/../cb")).toBe(false);
    expect(redirectUriMatches(["http://localhost/cb"], "http://localhost.example/cb")).toBe(false);
    expect(redirectUriMatches(["https://client.example/cb"], "https://client.example:443/cb")).toBe(false);
  });

  it("rejects oversized and unsupported metadata before inserting", async () => {
    expect((await register({ client_name: "x".repeat(17000) })).status).toBe(413);
    expect((await register({ redirect_uris: ["https://client.example/cb"], token_endpoint_auth_method: "client_secret_basic" })).status).toBe(400);
    expect(tx.mcpOAuthClient.create).not.toHaveBeenCalled();
  });

  it("enforces the registration quota before inserting", async () => {
    tx.mcpOAuthClient.count.mockResolvedValue(240);
    const response = await register({ redirect_uris: ["https://client.example/cb"] });
    expect(response.status).toBe(429);
    expect(tx.$queryRaw).toHaveBeenCalledOnce();
    expect(tx.mcpOAuthClient.create).not.toHaveBeenCalled();
  });
});
