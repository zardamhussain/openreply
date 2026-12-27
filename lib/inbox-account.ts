import type { InstagramAccountsResponse } from "@/app/api/instagram/accounts/route";

/**
 * The account the inbox should show: the one last used if it is still
 * connected, otherwise the default, so a removed account can't wedge the inbox.
 */
export function pickInboxAccount(
  data: InstagramAccountsResponse,
  previousId: string
): string {
  return data.instagramAccounts.some((account) => account.id === previousId)
    ? previousId
    : (data.selectedInstagramAccountId ?? "");
}
