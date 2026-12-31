/**
 * Instagram API with Unified Login: signing in, the business token it returns,
 * and the Instagram accounts that token covers.
 *
 * Meta apps made since late 2026 can only use this login. It is Facebook Login
 * for Business underneath, so it uses the Meta app's own ID and secret, a login
 * configuration instead of a list of scopes, and graph.facebook.com.
 * https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-unified-login
 */
import { createHmac } from "node:crypto";
import { requireEnv } from "@/lib/env";
import {
  handleResponse,
  MetaApiError,
  PermissionError,
  unifiedGraphBase,
  type MetaCredential,
} from "./client";

const TIMEOUT_MS = 15_000;

/** Without these OpenReply cannot see comments or answer them. */
const REQUIRED_PERMISSIONS = [
  "instagram_basic",
  "instagram_manage_comments",
  "instagram_manage_messages",
] as const;
export const PUBLISH_PERMISSION = "instagram_content_publish";
/** Everything OpenReply uses, so everything the configuration should ask for. */
const ALL_PERMISSIONS = [
  ...REQUIRED_PERMISSIONS,
  PUBLISH_PERMISSION,
  "instagram_manage_insights",
] as const;

/**
 * New comments and messages, taps on DM buttons, and read receipts. Button
 * taps drive the opening DM and the follow check, so they are not optional.
 */
const WEBHOOK_FIELDS = [
  "comments",
  "messages",
  "messaging_postbacks",
  "messaging_seen",
] as const;

export interface SharedInstagramAccount {
  id: string;
  username: string;
  name: string | null;
}

export interface UnifiedConnection {
  accessToken: string;
  /** Null when the token does not expire. */
  expiresAt: Date | null;
  businessId: string | null;
  permissions: string[];
  accounts: SharedInstagramAccount[];
}

/** What a login gave, for the logs. Never put the token or the code in here. */
export interface LoginCheck {
  /** As Meta names it. OpenReply needs a system user token. */
  tokenType: string | null;
  permissions: string[];
  missing: string[];
  /** Null while unknown: without the permissions Meta is not asked. */
  accountsGranted: boolean | null;
  /** Null when the token does not expire. */
  expiresAt: Date | null;
}

/** The login worked, but Meta left out permissions that OpenReply needs. */
export class MissingPermissionsError extends Error {
  constructor(public missing: string[]) {
    super(`Meta did not grant: ${missing.join(", ")}`);
    this.name = "MissingPermissionsError";
  }
}

export function unifiedRedirectUri(baseUrl: string) {
  return `${baseUrl}/api/instagram/unified/callback`;
}

/**
 * Meta's login page. The permissions come from the configuration, publishing
 * included, so none are listed here. `prompt=login` always offers both the
 * Instagram and the Facebook option. The rest is what the Login URL in Meta's
 * dashboard has: a system user token needs `override_default_response_type`.
 */
export function getUnifiedAuthorizationUrl(redirectUri: string, state: string) {
  const params = new URLSearchParams({
    client_id: requireEnv("META_APP_ID"),
    config_id: requireEnv("META_LOGIN_CONFIG_ID"),
    redirect_uri: redirectUri,
    response_type: "code",
    override_default_response_type: "true",
    display: "popup",
    prompt: "login",
    state,
  });
  return `https://www.facebook.com/dialog/oauth?${params}`;
}

async function get<T>(
  path: string,
  token: string | null,
  params: Record<string, string>
): Promise<T> {
  return handleResponse<T>(
    await fetch(`${unifiedGraphBase()}${path}?${new URLSearchParams(params)}`, {
      ...(token ? { headers: { Authorization: `Bearer ${token}` } } : {}),
      cache: "no-store",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
  );
}

/** What Meta says about a token: whether it is ours, and what it may do. */
async function inspectToken(accessToken: string) {
  const { data } = await get<{
    data?: {
      app_id?: string;
      is_valid?: boolean;
      type?: string;
      /** Seconds since 1970, or 0 for a token that does not expire. */
      expires_at?: number;
      scopes?: string[];
    };
  }>(
    "/debug_token",
    `${requireEnv("META_APP_ID")}|${requireEnv("FACEBOOK_APP_SECRET")}`,
    { input_token: accessToken }
  );
  if (!data?.is_valid || String(data.app_id) !== requireEnv("META_APP_ID"))
    throw new Error("Meta returned a token that is not valid for this app.");
  return {
    tokenType: data.type ?? null,
    permissions: data.scopes ?? [],
    expiresAt: data.expires_at ? new Date(data.expires_at * 1000) : null,
  };
}

async function listSharedAccounts(accessToken: string) {
  const accounts: SharedInstagramAccount[] = [];
  let after: string | undefined;
  // Bounded, in case Meta repeats a cursor.
  for (let page = 0; page < 20; page++) {
    const result = await get<{
      data?: { id: string; username: string; name?: string }[];
      paging?: { next?: string; cursors?: { after?: string } };
    }>("/me/assigned_instagram_accounts", accessToken, {
      fields: "id,username,name",
      limit: "100",
      ...(after ? { after } : {}),
    });
    for (const account of result.data ?? [])
      accounts.push({
        id: String(account.id),
        username: account.username,
        name: account.name ?? null,
      });
    after = result.paging?.next ? result.paging.cursors?.after : undefined;
    if (!after) break;
  }
  return accounts;
}

/**
 * Turn the code from the login page into a checked connection. The permissions
 * come first: without them Meta refuses the account list with an error that
 * tells the owner nothing about what to do.
 */
export async function completeUnifiedLogin(
  code: string,
  redirectUri: string,
  {
    wanted,
    onCheck,
  }: {
    wanted: "required" | "all";
    /** Called once, also when the login then fails. */
    onCheck: (check: LoginCheck) => Promise<void>;
  }
): Promise<UnifiedConnection> {
  const { access_token: accessToken } = await get<{ access_token?: string }>(
    "/oauth/access_token",
    null,
    {
      client_id: requireEnv("META_APP_ID"),
      client_secret: requireEnv("FACEBOOK_APP_SECRET"),
      redirect_uri: redirectUri,
      code,
    }
  );
  if (!accessToken) throw new Error("Meta returned no access token.");

  const { tokenType, permissions, expiresAt } = await inspectToken(accessToken);
  let accountsGranted: boolean | null = null;
  try {
    const missing = missingPermissions(permissions, wanted);
    if (missing.length) throw new MissingPermissionsError(missing);

    const accounts = await listSharedAccounts(accessToken).catch((error) => {
      // The permission is there, so Meta means that it covers no account.
      if (error instanceof PermissionError && /permission/i.test(error.message)) return [];
      throw error;
    });
    accountsGranted = accounts.length > 0;
    const me = await get<{ client_business_id?: string }>("/me", accessToken, {
      fields: "client_business_id",
    });
    return {
      accessToken,
      permissions,
      expiresAt,
      businessId: me.client_business_id ?? null,
      accounts,
    };
  } finally {
    await onCheck({
      tokenType,
      permissions,
      missing: missingPermissions(permissions, "all"),
      accountsGranted,
      expiresAt,
    });
  }
}

export function missingPermissions(
  granted: string[],
  wanted: "required" | "all"
): string[] {
  return (wanted === "all" ? ALL_PERMISSIONS : REQUIRED_PERMISSIONS).filter(
    (permission) => !granted.includes(permission)
  );
}

/** Ask Meta to send this account's events to the app. */
export async function subscribeUnifiedAccount(
  instagramId: string,
  accessToken: string
) {
  const { success } = await handleResponse<{ success?: boolean }>(
    await fetch(
      `${unifiedGraphBase()}/${encodeURIComponent(instagramId)}/subscribed_apps`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${accessToken}` },
        body: new URLSearchParams({
          subscribed_fields: WEBHOOK_FIELDS.join(","),
        }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      }
    )
  );
  if (!success) throw new Error("Meta did not confirm the webhook subscription.");
}

/**
 * Whether "Allow access to messages" is on in the Instagram app. While it is
 * off every DM fails, and only the account's owner can turn it on.
 */
export async function messagesAllowed(credential: MetaCredential) {
  if (typeof credential === "string") return true;
  try {
    await get(
      `/${encodeURIComponent(credential.instagramId)}/conversations`,
      credential.accessToken,
      { platform: "instagram", fields: "id", limit: "1" }
    );
    return true;
  } catch (error) {
    if (
      error instanceof MetaApiError &&
      error.code === 200 &&
      /disabled access/i.test(error.message)
    )
      return false;
    // Anything else says nothing about the setting.
    return null;
  }
}

/**
 * Renew a business token that expires. Meta only allows this when the
 * configuration also asks for `business_management`; otherwise it is refused
 * and the account has to be connected again. A token that never expires, which
 * is Meta's default, does not come here.
 */
export async function refreshUnifiedToken(
  accessToken: string,
  businessId: string | null
): Promise<{ accessToken: string; expiresIn: number }> {
  if (!businessId)
    throw new Error("The business portfolio is unknown. Connect again.");
  const body = new URLSearchParams({
    set_token_expires_in_60_days: "true",
    appsecret_proof: createHmac("sha256", requireEnv("FACEBOOK_APP_SECRET"))
      .update(accessToken)
      .digest("hex"),
  });
  const result = await handleResponse<{ access_token?: string }>(
    await fetch(
      `${unifiedGraphBase()}/${encodeURIComponent(businessId)}/system_user_access_tokens`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${accessToken}` },
        body,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      }
    )
  );
  if (!result.access_token) throw new Error("Meta returned no access token.");
  return { accessToken: result.access_token, expiresIn: 60 * 86_400 };
}
