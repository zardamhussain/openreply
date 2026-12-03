import { createHash, randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { Client } from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PrismaClient } from "../app/generated/prisma/client";
import { POST } from "../app/oauth/token/route";
import { authenticateMcpToken, createAuthorizationCode } from "../lib/integrations/oauth-tokens";
import { mcpResource } from "../lib/integrations/oauth-metadata";

const state = vi.hoisted(() => ({ db: undefined as unknown as PrismaClient }));
vi.mock("@/lib/db/client", () => ({ get prisma() { return state.db; } }));
vi.mock("@/lib/integrations/auth", () => ({ rateLimitIntegration: vi.fn() }));
const databaseUrl = process.env.TEST_DATABASE_URL;
const schema = "mcp_oauth_" + randomBytes(8).toString("hex");
let sql: Client;
const verifier = randomBytes(48).toString("base64url");
const redirect = "https://client.example/callback";
async function exchange(params: Record<string, string>) {
  return POST(new Request("http://localhost/oauth/token", { method: "POST", body: new URLSearchParams({
    client_id: "client", ...params,
  }) }));
}
async function authorize() {
  const code = await createAuthorizationCode({ clientId: "client", workspaceId: "workspace", userId: "user",
    scopes: ["campaigns:read"], resource: mcpResource(), redirectUri: redirect,
    codeChallenge: createHash("sha256").update(verifier).digest("base64url") });
  return { code, grant_type: "authorization_code", code_verifier: verifier, redirect_uri: redirect };
}
const authenticate = (access: string) => authenticateMcpToken(new Request(mcpResource(), {
  headers: { Authorization: "Bearer " + access },
}));

describe.skipIf(!databaseUrl)("MCP OAuth grants on PostgreSQL", () => {
  beforeAll(async () => {
    sql = new Client({ connectionString: databaseUrl });
    await sql.connect();
    await sql.query('CREATE SCHEMA "' + schema + '"');
    await sql.query('SET search_path TO "' + schema + '"');
    const migrations = path.join(__dirname, "../prisma/migrations");
    for (const dir of readdirSync(migrations, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name).sort()) {
      await sql.query(readFileSync(path.join(migrations, dir, "migration.sql"), "utf8"));
    }
    state.db = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }, { schema }) });
    await state.db.user.create({ data: { id: "user" } });
    await state.db.workspace.create({ data: { id: "workspace", name: "Example", ownerId: "user" } });
    await state.db.workspaceMember.create({ data: { userId: "user", workspaceId: "workspace", role: "MEMBER" } });
    for (const id of ["client", "other"]) await state.db.mcpOAuthClient.create({ data: {
      id, name: id, redirectUris: [redirect], grantTypes: ["authorization_code", "refresh_token"],
    } });
  }, 60_000);
  afterAll(async () => {
    await state.db?.$disconnect();
    if (sql) { await sql.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE'); await sql.end(); }
  });

  it("binds PKCE, exact redirect, client and resource, then revokes a replayed code", async () => {
    const form = await authorize();
    const invalidBindings: Record<string, string>[] = [{ code_verifier: "a".repeat(48) }, { redirect_uri: redirect + "/" },
      { client_id: "other" }, { resource: "https://other.example/mcp" }];
    for (const changes of invalidBindings) {
      expect((await exchange({ ...form, ...changes })).status).toBe(400);
    }
    const results = await Promise.all([exchange(form), exchange(form)]);
    expect(results.map(r => r.status).sort()).toEqual([200, 400]);
    const issued = await results.find(r => r.ok)!.json();
    await expect(authenticate(issued.access_token)).rejects.toMatchObject({ status: 401 });
  });
  it("rotates once under concurrent refresh and revokes the entire grant on replay", async () => {
    const issued = await (await exchange(await authorize())).json();
    await expect(authenticate(issued.access_token)).resolves.toMatchObject({ workspaceId: "workspace", scopes: ["campaigns:read"] });
    const refresh = { grant_type: "refresh_token", refresh_token: issued.refresh_token };
    expect((await exchange({ ...refresh, client_id: "other" })).status).toBe(400);
    expect((await exchange({ ...refresh, scope: "other" })).status).toBe(400);
    const results = await Promise.all([exchange(refresh), exchange(refresh)]);
    expect(results.map(r => r.status).sort()).toEqual([200, 400]);
    const rotated = await results.find(r => r.ok)!.json();
    await expect(authenticate(rotated.access_token)).rejects.toMatchObject({ status: 401 });
    expect((await exchange({ ...refresh, refresh_token: rotated.refresh_token })).status).toBe(400);
  });
  it("rejects expired tokens and removes grants when membership ends", async () => {
    const form = await authorize();
    const issued = await (await exchange(form)).json();
    const grant = await state.db.mcpOAuthGrant.findUniqueOrThrow({ where: {
      codeHash: createHash("sha256").update(form.code).digest("hex"),
    } });
    await state.db.mcpOAuthToken.updateMany({ where: { grantId: grant.id }, data: { accessExpiresAt: new Date(0) } });
    await expect(authenticate(issued.access_token)).rejects.toMatchObject({ status: 401 });
    const rotated = await (await exchange({ grant_type: "refresh_token", refresh_token: issued.refresh_token })).json();
    await expect(authenticate(rotated.access_token)).resolves.toMatchObject({ workspaceId: "workspace" });
    await state.db.workspaceMember.deleteMany({ where: { userId: "user" } });
    await expect(authenticate(rotated.access_token)).rejects.toMatchObject({ status: 401 });
    expect((await exchange({ grant_type: "refresh_token", refresh_token: rotated.refresh_token })).status).toBe(400);
  });
});
