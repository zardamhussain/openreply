import { exchangeTokens, OAuthTokenError } from "@/lib/integrations/oauth-tokens";

import { ApiError, readBodyText } from "@/lib/integrations/http";

const headers = { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store", Pragma: "no-cache" };
const error = (code: string, status = 400) => Response.json({ error: code }, { status, headers });

export function OPTIONS() {
  return new Response(null, { status: 204, headers: { ...headers,
    "Access-Control-Allow-Methods": "POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type",
  } });
}

export async function POST(request: Request) {
  if (request.headers.get("authorization")) return error("invalid_client", 401);
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/x-www-form-urlencoded") {
    return error("invalid_request");
  }
  let form: URLSearchParams;
  try {
    form = new URLSearchParams(await readBodyText(request, 16 * 1024));
  } catch (err) {
    return error("invalid_request", err instanceof ApiError ? err.status : 400);
  }
  if (new Set(form.keys()).size !== [...form.keys()].length) return error("invalid_request");
  if (form.has("client_secret") || form.has("client_assertion")) return error("invalid_client");
  try {
    return Response.json(await exchangeTokens(form), { headers });
  } catch (err) {
    return err instanceof OAuthTokenError ? error(err.message) : error("server_error", 500);
  }
}
