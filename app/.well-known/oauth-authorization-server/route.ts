import { oauthIssuer } from "@/lib/integrations/oauth-metadata";
import { SERVICE_SCOPES } from "@/lib/integrations/scopes";

export function GET() {
  const issuer = oauthIssuer();
  return Response.json({
    issuer,
    authorization_endpoint: issuer + "/oauth/authorize",
    token_endpoint: issuer + "/oauth/token",
    registration_endpoint: issuer + "/oauth/register",
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: SERVICE_SCOPES,
    authorization_response_iss_parameter_supported: true,
  }, { headers: { "Access-Control-Allow-Origin": "*" } });
}
