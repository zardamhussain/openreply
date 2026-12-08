import { createHmac, timingSafeEqual } from "node:crypto";
import { prisma } from "@/lib/db/client";
import { requireEnv } from "@/lib/env";
import { mcpResource, oauthIssuer, redirectUriMatches } from "@/lib/integrations/oauth-metadata";
import { createAuthorizationCode } from "@/lib/integrations/oauth-tokens";
import { MCP_SCOPES } from "@/lib/integrations/scopes";
import { canManageWorkspace, getCurrentWorkspaceContext } from "@/lib/workspace-access";

const headers = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self' https: http:",
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
};

function reject(message: string, status = 400) {
  return new Response(message, { status, headers });
}

function redirect(location: URL) {
  return new Response(null, { status: 303, headers: { ...headers, Location: location.href } });
}

function escapeHtml(value: string) {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function consentProof(query: string, userId: string, workspaceId: string, expires: number) {
  return createHmac("sha256", requireEnv("NEXTAUTH_SECRET"))
    .update(JSON.stringify(["mcp-consent", query, userId, workspaceId, expires]))
    .digest("base64url");
}

async function authorize(request: Request, submitting: boolean) {
  const url = new URL(request.url);
  const params = url.searchParams;
  const one = (name: string) => params.getAll(name).length === 1 ? params.get(name) : null;
  const clientId = one("client_id");
  const redirectUri = one("redirect_uri");
  if (!clientId || !redirectUri) return reject("Missing or ambiguous OAuth client or redirect URI.");
  const client = await prisma.mcpOAuthClient.findUnique({ where: { id: clientId } });
  if (!client || !redirectUriMatches(client.redirectUris, redirectUri)) {
    return reject("Unknown OAuth client or unregistered redirect URI.");
  }

  const callback = new URL(redirectUri);
  function finish(key: "code" | "error", value: string) {
    const target = new URL(callback);
    target.searchParams.set(key, value);
    target.searchParams.set("iss", oauthIssuer());
    const state = one("state");
    if (state !== null) target.searchParams.set("state", state);
    return redirect(target);
  }
  if ([...params.keys()].some(key => params.getAll(key).length > 1)) return finish("error", "invalid_request");
  if (one("response_type") !== "code") return finish("error", "unsupported_response_type");
  const resource = one("resource");
  if (resource !== mcpResource() || !resource) return finish("error", "invalid_target");
  const rawScope = one("scope");
  const requestedScopes = rawScope ? [...new Set(rawScope.split(" "))] : null;
  if (requestedScopes && requestedScopes.some(s => !MCP_SCOPES.some(allowed => allowed === s))) {
    return finish("error", "invalid_scope");
  }
  const codeChallenge = one("code_challenge");
  if (!codeChallenge || !/^[A-Za-z0-9_-]{43}$/.test(codeChallenge) || one("code_challenge_method") !== "S256") {
    return finish("error", "invalid_request");
  }
  const context = await getCurrentWorkspaceContext();
  if (!context) {
    if (submitting) return reject("Your sign-in expired. Restart the connection.", 403);
    const login = new URL("/login", oauthIssuer());
    login.searchParams.set("callbackUrl", url.pathname + url.search);
    return redirect(login);
  }
  const scopes = requestedScopes ?? (canManageWorkspace(context.role) ? [...MCP_SCOPES] : ["campaigns:read", "posts:read"]);
  if (scopes.includes("posts:write") && !canManageWorkspace(context.role)) {
    return finish("error", "access_denied");
  }
  const { userId, workspaceId } = context;
  if (submitting) {
    if (request.headers.get("origin") !== new URL(oauthIssuer()).origin) return reject("Invalid consent origin.", 403);
    const form = await request.formData().catch(() => null);
    const expires = Number(form?.get("expires"));
    const proof = form?.get("proof");
    const expected = consentProof(url.search, userId, workspaceId, expires);
    if (!Number.isSafeInteger(expires) || expires <= Date.now() || typeof proof !== "string" ||
        !/^[A-Za-z0-9_-]{43}$/.test(proof) || !timingSafeEqual(Buffer.from(proof), Buffer.from(expected))) {
      return reject("Consent expired or the account or request changed. Restart the connection.", 403);
    }
    if (form?.get("decision") === "deny") return finish("error", "access_denied");
    if (form?.get("decision") !== "allow") return reject("Choose Allow or Deny.");
    const code = await createAuthorizationCode({ userId, workspaceId, clientId, redirectUri, resource, scopes, codeChallenge });
    return finish("code", code);
  }

  const expires = Date.now() + 10 * 60_000;
  const proof = consentProof(url.search, userId, workspaceId, expires);
  const capabilities = [
    scopes.includes("campaigns:read") ? "read campaigns and campaign statistics" : null,
    scopes.includes("posts:read") ? "read connected accounts and scheduled posts" : null,
    scopes.includes("posts:write") ? "create, schedule, publish, and cancel posts" : null,
  ].filter(Boolean).join(", ");
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark"><title>Connect to OpenReply</title>
<style>
  :root { font-family: system-ui, sans-serif; line-height: 1.55; }
  body { margin: 0; padding: 8vh 1rem; }
  main { max-width: 30rem; margin: auto; padding: clamp(1.25rem, 4vw, 2.5rem); border: 1px solid #8887; border-radius: .75rem; overflow-wrap: anywhere; }
  h1 { margin-top: 0; font-size: 1.7rem; line-height: 1.2; }
  form { display: flex; gap: .75rem; margin-top: 1.5rem; }
  button { padding: .6rem 1rem; border: 1px solid #8888; border-radius: .35rem; font: inherit; cursor: pointer; }
  button[value="allow"] { color: white; background: #4338ca; }
</style></head><body><main>
<h1>Connect to OpenReply</h1>
<p><strong>${escapeHtml(client.name)}</strong> is requesting access to the workspace <strong>${escapeHtml(context.workspace.name)}</strong> with your account.</p>
<p>This app can ${escapeHtml(capabilities)} (<code>${escapeHtml(scopes.join(" "))}</code>).</p>
<p>After you decide, OpenReply will return you to <strong>${escapeHtml(callback.host)}</strong>.</p>
<form method="post"><input type="hidden" name="expires" value="${expires}"><input type="hidden" name="proof" value="${proof}">
<button name="decision" value="deny">Deny</button> <button name="decision" value="allow">Allow access</button>
</form></main></body></html>`;
  return new Response(html, { headers: { ...headers, "Referrer-Policy": "same-origin", "Content-Type": "text/html; charset=utf-8" } });
}

export function GET(request: Request) { return authorize(request, false); }
export function POST(request: Request) { return authorize(request, true); }
