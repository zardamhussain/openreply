/** Destructive test fixtures: use ONLY a disposable loopback database/server. */
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../app/generated/prisma/client";
import { hashServiceToken, newServiceToken } from "../lib/integrations/auth";

const base = process.env.TEST_BASE_URL;
const databaseUrl = process.env.TEST_DATABASE_URL;
if (!base || !databaseUrl) throw new Error("TEST_BASE_URL and TEST_DATABASE_URL required (disposable local services only)");
for (const address of [base, databaseUrl]) {
  if (!["127.0.0.1", "localhost", "[::1]"].includes(new URL(address).hostname)) throw new Error("Only loopback test services permitted");
}
const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });
const suffix = randomBytes(8).toString("hex");
const ownerId = `mcp_http_owner_${suffix}`;
const workspaceId = `mcp_http_workspace_${suffix}`;
const token = newServiceToken();
let rpcId = 0;
let registeredClient: string | undefined;
let oauthAccess = "";
const headers = { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" };
async function rpc(method: string, params?: unknown) {
  const response = await fetch(`${base}/api/mcp`, { method: "POST", headers: {...headers, authorization: "Bearer " + oauthAccess}, body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }) });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  return (await response.json()).result;
}

async function main() {
try {
  await db.user.create({ data: { id: ownerId, email: `${suffix}@example.test` } });
  await db.workspace.create({ data: { id: workspaceId, name: "Local HTTP fixture", ownerId } });
  const account = await db.socialAccount.create({ data: { workspaceId, platformUserId: suffix, username: "fixture", accessToken: "dummy-local-only" } });
  const campaign = await db.automation.create({ data: { workspaceId, socialAccountId: account.id, name: "HTTP example", keywords: ["LINK"], dmMessage: "Local test", isActive: false,
    trackedLinks: { create: { workspaceId, slug: suffix, destinationUrl: "https://example.test/guide", label: "Guide", position: 0 } } } });
  const serviceKey = await db.serviceKey.create({ data: { workspaceId, name: "HTTP fixture", tokenHash: hashServiceToken(token), scopes: ["campaigns:read"], expiresAt: new Date(Date.now() + 86400000) } });
  // Use a disposable user's existing OpenReply session, as the consent page would after sign-in.
  await db.workspaceMember.create({ data: {workspaceId, userId:ownerId, role:"MEMBER"} });
  const session = randomBytes(32).toString("hex");
  await db.session.create({data:{sessionToken:session,userId:ownerId,expires:new Date(Date.now()+600000)}});
  const cookie = "authjs.session-token=" + session;
  const resource = base + "/api/mcp";
  const challenge = await fetch(resource);
  assert.equal(challenge.status,401);
  const metadata = await (await fetch(challenge.headers.get("www-authenticate")!.match(/resource_metadata="([^"]+)"/)![1])).json();
  assert.equal(metadata.resource,resource);
  const server = await (await fetch(metadata.authorization_servers[0]+"/.well-known/oauth-authorization-server")).json();
  const redirect = "http://127.0.0.1:40215/callback";
  const registration=await fetch(server.registration_endpoint,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({
    client_name:"Local verification client",redirect_uris:[redirect],grant_types:["authorization_code","refresh_token"],token_endpoint_auth_method:"none"
  })});
  assert.equal(registration.status,201);
  const clientId:string=(await registration.json()).client_id;
  registeredClient=clientId;
  const verifier=randomBytes(32).toString("base64url");
  const authorize=new URL(server.authorization_endpoint);
  authorize.search=new URLSearchParams({client_id:clientId,redirect_uri:redirect,response_type:"code",code_challenge_method:"S256",
    code_challenge:createHash("sha256").update(verifier).digest("base64url"),resource,scope:"campaigns:read",state:suffix}).toString();
  const signIn=await fetch(authorize,{redirect:"manual"});
  assert.equal(new URL(signIn.headers.get("location")!).pathname,"/login");
  const consent=await fetch(authorize,{headers:{cookie}});
  const html=await consent.text();assert.equal(consent.status,200);
  const form=new URLSearchParams({decision:"allow"});
  for(const [,name,value] of html.matchAll(/type="hidden" name="([^"]+)" value="([^"]+)"/g)) form.set(name,value);
  const approval=await fetch(authorize,{method:"POST",headers:{cookie,origin:base!},body:form,redirect:"manual"});
  const callback=new URL(approval.headers.get("location")!);
  assert.equal(callback.origin+callback.pathname,redirect);assert.equal(callback.searchParams.get("state"),suffix);
  const exchange=(params:Record<string,string>)=>fetch(server.token_endpoint,{method:"POST",body:new URLSearchParams({client_id:clientId,resource,...params})});
  const issued=await exchange({grant_type:"authorization_code",code:callback.searchParams.get("code")!,redirect_uri:redirect,code_verifier:verifier});
  assert.equal(issued.status,200);
  const pair=await issued.json();
  const rotated=await exchange({grant_type:"refresh_token",refresh_token:pair.refresh_token});
  assert.equal(rotated.status,200);
  const renewed=await rotated.json();
  assert.ok(renewed.refresh_token && renewed.refresh_token!==pair.refresh_token);
  oauthAccess=renewed.access_token;
  assert.equal((await fetch(resource,{headers})).status,401);
  assert.equal((await rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "http-test", version: "1" } })).protocolVersion, "2025-11-25");
  assert.equal((await rpc("tools/list")).tools.length, 3);
  const detail = JSON.parse((await rpc("tools/call", { name: "get_campaign", arguments: { id: campaign.id } })).content[0].text);
  assert.equal(detail.trackedDestinationUrl, "https://example.test/guide");
  assert.equal(detail.secondaryDestinationUrl, null);
  assert.equal(detail.trackedLinks.length, 1);
  assert.equal(detail.reportShareSlug, undefined);
  assert.equal(detail.instagramAccount, undefined);
  const rest = await fetch(`${base}/api/v1/campaigns?id=${campaign.id}`, { headers });
  assert.equal(rest.status, 200);
  assert.deepEqual((await rest.json()).data, detail);
  assert.equal((await fetch(`${base}/api/v1/campaigns`, { headers })).status, 200);
  assert.equal((await fetch(`${base}/api/v1/campaigns`)).status, 401);
  assert.equal((await fetch(`${base}/api/v1/campaigns?id=not-this-workspace`, { headers })).status, 404);
  assert.equal((await fetch(`${base}/api/v1/campaigns`, { method: "POST", headers, body: "{}" })).status, 405);
  assert.equal((await rpc("tools/call", { name: "create_draft", arguments: {} })).isError, true);
  assert.equal((await fetch(`${base}/api/mcp`, { method: "POST", headers: { ...headers, authorization:"Bearer "+oauthAccess, origin: "https://evil.test" }, body: "{}" })).status, 403);
  assert.equal((await fetch(`${base}/api/mcp`, { method: "POST", headers: {...headers,authorization:"Bearer "+oauthAccess}, body: JSON.stringify({ padding: "x".repeat(65536) }) })).status, 413);
  assert.equal((await db.automation.findUniqueOrThrow({ where: { id: campaign.id } })).isActive, false);
  await db.serviceKey.update({ where: { id: serviceKey.id }, data: { scopes: [] } });
  assert.equal((await fetch(`${base}/api/v1/campaigns`, { headers })).status, 403);
  await db.serviceKey.update({ where: { id: serviceKey.id }, data: { revokedAt: new Date() } });
  assert.equal((await fetch(`${base}/api/v1/campaigns`, { headers })).status, 401);
  await db.serviceKey.update({ where: { id: serviceKey.id }, data: { revokedAt: null, expiresAt: new Date(0) } });
  assert.equal((await fetch(`${base}/api/v1/campaigns`, { headers })).status, 401);
  const connections=await (await fetch(base+"/api/integrations/connections",{headers:{cookie}})).json();
  const grant=connections.connections.find((c:{client:{name:string}})=>c.client.name==="Local verification client");
  assert.ok(grant);
  assert.equal((await fetch(base+"/api/integrations/connections?id="+grant.id,{method:"DELETE",headers:{cookie,origin:base!}})).status,200);
  assert.equal((await fetch(resource,{headers:{authorization:"Bearer "+oauthAccess}})).status,401);
  assert.equal((await exchange({grant_type:"refresh_token",refresh_token:renewed.refresh_token})).status,400);
  console.log("PASS: real local HTTP MCP/REST, DB/Redis authentication, scoped details, boundaries, revocation and expiry; no messages sent.");
} finally {
  if(registeredClient) await db.mcpOAuthClient.deleteMany({where:{id:registeredClient}});
  await db.user.deleteMany({ where: { id: ownerId } });
  await db.$disconnect();
}
}

void main().catch(error => { console.error(error); process.exitCode = 1; });
