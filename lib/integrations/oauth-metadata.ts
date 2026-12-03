import { getBaseUrl } from "@/lib/env";
import { SERVICE_SCOPES } from "./scopes";

export function oauthIssuer() {
  return new URL(getBaseUrl()).origin;
}

export function mcpResource() {
  return oauthIssuer() + "/api/mcp";
}

export function mcpResourceMetadataUrl() {
  return oauthIssuer() + "/.well-known/oauth-protected-resource/api/mcp";
}

export function protectedResourceMetadata() {
  return Response.json({
    resource: mcpResource(),
    authorization_servers: [oauthIssuer()],
    bearer_methods_supported: ["header"],
    scopes_supported: SERVICE_SCOPES,
  }, { headers: { "Access-Control-Allow-Origin": "*" } });
}

const loopback = /^http:\/\/(127\.0\.0\.1|\[::1\]|localhost)(?::\d+)?(?=[/?]|$)/;

export function validRedirectUri(uri: string) {
  if (uri.length > 2048 || /[\x00-\x20\x7f#*\\]/.test(uri)) return false;
  try {
    const url = new URL(uri);
    return !url.username && !url.password &&
      (/^https:\/\/[^/]/.test(uri) || loopback.test(uri));
  } catch {
    return false;
  }
}

export function redirectUriMatches(registered: string[], requested: string) {
  if (!validRedirectUri(requested)) return false;
  // Native apps may choose an ephemeral loopback port. Preserve every other
  // character, including query order, encoding and path segments.
  return registered.some(uri => uri === requested ||
    (loopback.test(uri) && loopback.test(requested) &&
      uri.replace(loopback, "http://$1") === requested.replace(loopback, "http://$1")));
}
