/**
 * Whether Zernio and Meta know the same people by the same IDs. Meta says an
 * Instagram-scoped ID belongs to the person and the account they write to, and
 * is the same in every app. It does not say that it is the same for each kind
 * of login, and nobody outside can see which kind Zernio uses. So compare: a
 * username belongs to one person, and both inboxes list it with an ID.
 */
import { getConversations, type InstagramContext } from "./provider";

async function people(context: InstagramContext, igUserId: string) {
  const ids = new Map<string, string>();
  for (const { participants } of await getConversations({ context, igUserId }))
    for (const { id, username } of participants?.data ?? [])
      if (id && username && id !== igUserId) ids.set(username.toLowerCase(), id);
  return ids;
}

/** Null when nobody is in both inboxes, or one of them could not be read. */
export async function samePersonIds(
  igUserId: string,
  first: InstagramContext,
  second: InstagramContext
): Promise<boolean | null> {
  try {
    const [a, b] = await Promise.all([people(first, igUserId), people(second, igUserId)]);
    const both = [...a.keys()].filter((name) => b.has(name));
    if (both.some((name) => a.get(name) === b.get(name))) return true;
    // One name that differs proves nothing: usernames can change hands.
    return both.length > 1 ? false : null;
  } catch {
    return null;
  }
}
