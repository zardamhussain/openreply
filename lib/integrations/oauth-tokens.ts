import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Prisma, McpOAuthGrant } from "@/app/generated/prisma/client";
import { prisma } from "@/lib/db/client";
import { rateLimitIntegration, type ServiceContext } from "./auth";
import { ApiError } from "./http";
import { mcpResource } from "./oauth-metadata";

const ACCESS_SECONDS = 3600;
const REFRESH_MS = 30 * 24 * 3600 * 1000;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const secret = (prefix: string) => prefix + randomBytes(32).toString("base64url");

export class OAuthTokenError extends Error {}

export async function createAuthorizationCode(input: {
  clientId: string; workspaceId: string; userId: string; redirectUri: string;
  resource: string; scopes: string[]; codeChallenge: string;
}) {
  const code = secret("ormc_");
  await prisma.mcpOAuthGrant.create({ data: {
    ...input, codeHash: hash(code), codeExpiresAt: new Date(Date.now() + 5 * 60_000),
  } });
  return code;
}

async function issueTokens(tx: Prisma.TransactionClient, grant: McpOAuthGrant, allowRefresh: boolean) {
  const access = secret("orma_");
  const refresh = allowRefresh ? secret("ormr_") : undefined;
  await tx.mcpOAuthToken.create({ data: {
    grantId: grant.id, accessHash: hash(access), accessExpiresAt: new Date(Date.now() + ACCESS_SECONDS * 1000),
    refreshHash: refresh && hash(refresh),
    refreshExpiresAt: refresh ? new Date(grant.createdAt.getTime() + REFRESH_MS) : null,
  } });
  return { access_token: access, token_type: "Bearer", expires_in: ACCESS_SECONDS,
    refresh_token: refresh, scope: grant.scopes.join(" ") };
}

export async function exchangeTokens(form: URLSearchParams) {
  const grantType = form.get("grant_type");
  if (grantType !== "authorization_code" && grantType !== "refresh_token") throw new OAuthTokenError("unsupported_grant_type");
  const clientId = form.get("client_id");
  if (!clientId) throw new OAuthTokenError("invalid_client");
  const resource = form.get("resource") ?? mcpResource();
  if (resource !== mcpResource()) throw new OAuthTokenError("invalid_target");
  const client = await prisma.mcpOAuthClient.findUnique({ where: { id: clientId } });
  if (!client) throw new OAuthTokenError("invalid_client");
  if (!client.grantTypes.includes(grantType)) throw new OAuthTokenError("unauthorized_client");

  const result = await prisma.$transaction(async tx => {
    if (grantType === "authorization_code") {
      const grant = await tx.mcpOAuthGrant.findUnique({ where: { codeHash: hash(form.get("code") ?? "") } });
      const verifier = form.get("code_verifier") ?? "";
      if (!grant || grant.revokedAt || grant.clientId !== clientId || grant.resource !== resource ||
        grant.redirectUri !== form.get("redirect_uri") || !/^[a-zA-Z0-9._~-]{43,128}$/.test(verifier)) return null;
      const challenge = createHash("sha256").update(verifier).digest("base64url");
      if (!/^[A-Za-z0-9_-]{43}$/.test(grant.codeChallenge) ||
          !timingSafeEqual(Buffer.from(challenge), Buffer.from(grant.codeChallenge))) return null;
      const now = new Date();
      if (grant.codeExpiresAt <= now) return null;
      const claimed = await tx.mcpOAuthGrant.updateMany({ where: { id: grant.id, codeUsedAt: null, revokedAt: null,
        codeExpiresAt: { gt: now } }, data: { codeUsedAt: now } });
      if (claimed.count) return issueTokens(tx, grant, client.grantTypes.includes("refresh_token"));
      await tx.mcpOAuthGrant.updateMany({ where: { id: grant.id, codeUsedAt: { not: null } }, data: { revokedAt: now } });
      return null;
    }

    const token = await tx.mcpOAuthToken.findUnique({ where: { refreshHash: hash(form.get("refresh_token") ?? "") },
      include: { grant: true } });
    if (!token || token.grant.revokedAt || token.grant.clientId !== clientId ||
      token.grant.resource !== resource || !token.refreshExpiresAt || token.refreshExpiresAt <= new Date()) return null;
    if (form.has("scope") && form.get("scope") !== token.grant.scopes.join(" ")) throw new OAuthTokenError("invalid_scope");
    const rotated = await tx.mcpOAuthToken.updateMany({ where: { id: token.id, rotatedAt: null }, data: { rotatedAt: new Date() } });
    if (rotated.count) return issueTokens(tx, token.grant, true);
    await tx.mcpOAuthGrant.updateMany({ where: { id: token.grantId }, data: { revokedAt: new Date() } });
    return null;
  });
  // Commit replay revocation before reporting the failed exchange.
  if (!result) throw new OAuthTokenError("invalid_grant");
  return result;
}

export async function authenticateMcpToken(request: Request): Promise<ServiceContext> {
  const bearer = request.headers.get("authorization")?.match(/^Bearer (orma_[A-Za-z0-9_-]{43})$/i)?.[1];
  if (!bearer) throw new ApiError("OAuth bearer token required", 401);
  const token = await prisma.mcpOAuthToken.findUnique({
    where: { accessHash: hash(bearer) },
    include: { grant: { include: { member: { select: { role: true } } } } },
  });
  // The grant references the exact membership with ON DELETE CASCADE.
  if (!token || token.rotatedAt || token.accessExpiresAt <= new Date() || token.grant.revokedAt ||
      token.grant.resource !== mcpResource()) throw new ApiError("Invalid or expired access token", 401);
  await rateLimitIntegration(token.grantId);
  return {
    workspaceId: token.grant.workspaceId,
    keyId: token.grantId,
    scopes: token.grant.scopes,
    userId: token.grant.userId,
    role: token.grant.member.role,
  };
}
