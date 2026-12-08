import { z } from "zod";
import { prisma } from "@/lib/db/client";
import { ApiError, readJson } from "@/lib/integrations/http";
import { validRedirectUri } from "@/lib/integrations/oauth-metadata";
import { MCP_SCOPES } from "@/lib/integrations/scopes";

const allowedScopes = new Set<string>(MCP_SCOPES);
const validScopeString = (value: string) => {
  const parts = value.split(" ");
  return parts.length > 0 && parts.every(s => allowedScopes.has(s));
};

const metadata = z.object({
  redirect_uris: z.array(z.string().refine(validRedirectUri)).min(1).max(10),
  client_name: z.string().trim().min(1).max(120).optional(),
  token_endpoint_auth_method: z.literal("none").optional(),
  grant_types: z.array(z.enum(["authorization_code", "refresh_token"])).min(1).max(2)
    .refine(types => types.includes("authorization_code")).default(["authorization_code"]),
  response_types: z.tuple([z.literal("code")]).optional(),
  scope: z.string().refine(validScopeString).optional(),
});

const headers = {
  "Cache-Control": "no-store",
  "Access-Control-Allow-Origin": "*",
};

export function OPTIONS() {
  return new Response(null, { status: 204, headers: {
    ...headers, "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  } });
}

export async function POST(request: Request) {
  try {
    const parsed = metadata.safeParse(await readJson(request, 16 * 1024));
    if (!parsed.success) {
      const invalidRedirect = parsed.error.issues.some(issue => issue.path[0] === "redirect_uris");
      return Response.json({ error: invalidRedirect ? "invalid_redirect_uri" : "invalid_client_metadata" }, { status: 400, headers });
    }
    const input = parsed.data;
    const client = await prisma.$transaction(async tx => {
      // A database-wide hourly quota works across replicas and does not trust
      // deployment-specific forwarded IP headers. Serialize the check + insert.
      await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended('openreply:oauth:register', 0))`;
      const recent = await tx.mcpOAuthClient.count({ where: { createdAt: { gte: new Date(Date.now() - 3600_000) } } });
      if (recent >= 240) return null;
      return tx.mcpOAuthClient.create({ data: {
        name: input.client_name ?? "Unnamed OAuth client",
        redirectUris: [...new Set(input.redirect_uris)],
        grantTypes: [...new Set(input.grant_types)],
      } });
    });
    if (!client) return Response.json({ error: "temporarily_unavailable" }, {
      status: 429, headers: { ...headers, "Retry-After": "3600" },
    });
    return Response.json({
      client_id: client.id, client_id_issued_at: Math.floor(client.createdAt.getTime() / 1000),
      client_name: client.name, redirect_uris: client.redirectUris,
      grant_types: client.grantTypes, response_types: ["code"],
      token_endpoint_auth_method: "none", scope: input.scope ?? MCP_SCOPES.join(" "),
    }, { status: 201, headers });
  } catch (error) {
    if (error instanceof ApiError) return Response.json({ error: "invalid_client_metadata", error_description: error.message }, { status: error.status, headers });
    throw error;
  }
}
