import type { StaticMessageKey } from "@/lib/i18n";

/**
 * Why an account was not moved. Every one of these is raised before anything
 * is saved, or after everything done so far was undone.
 * Posts that Zernio may have changed are put back by the worker.
 */
export const SWITCH_REASONS = {
  denied: "The login at Meta was cancelled.",
  login: "The login at Meta did not finish. Try again in a few minutes.",
  permissions:
    "Meta did not grant every permission. Start again and leave them all on. If your Meta app only has Standard Access, choose the Facebook option and log in as a person who has a role on the app and full control of the business portfolio that owns the Instagram account. Check that the login configuration of your Meta app lists these permissions:",
  wrong_account:
    "This account was not among the Instagram accounts you shared at Meta. Start again and choose this one. You shared:",
  id_mismatch:
    "The account you shared at Meta is not the one that OpenReply has from Zernio, even if the names are the same. If the account was replaced in Zernio, connect it to OpenReply as a new one.",
  not_proven:
    "Zernio did not give Instagram’s ID for this account, and it has too few posts to compare, so OpenReply cannot be sure that it is the same one. Reconnect the account in Zernio, then try again.",
  already_connected:
    "This Instagram account is already connected to OpenReply a second time, here or in another workspace. Disconnect that connection first, then try again.",
  profile: "Meta did not let OpenReply read this account. Try again in a few minutes.",
  messages_off:
    "Messages are blocked for this account. In the Instagram app, turn on “Allow access to messages” in the message settings, then try again.",
  campaign_posts:
    "The posts that these campaigns watch could not be found through the new connection, so the campaigns would stop working. Pause them or choose another post, then try again:",
  comment_ids:
    "The new connection numbers comments differently, so comments that already got an answer could get a second one.",
  comments_unclear:
    "OpenReply could not check that comments keep their numbers, so comments that already got an answer could get a second one. Try again in 15 minutes.",
  subscribe: "Meta did not agree to send new comments and messages to OpenReply. Try again in a few minutes.",
  posts_waiting:
    "Posts are waiting on Zernio’s schedule. Start again and agree to move them, or cancel them first.",
  posts_busy:
    "A post is being published, is due in the next 10 minutes, or is still being checked after an earlier switch. Wait up to 15 minutes, then try again.",
  posts_unsupported:
    "A scheduled post cannot be published through the new connection. Edit or cancel it, then try again.",
  posts_too_many: "More than 20 posts are waiting on Zernio’s schedule. Cancel some or wait until they are out.",
  zernio_schedule:
    "Zernio did not confirm that a waiting post was taken off its schedule. OpenReply checks it there and puts it back by itself. Try again in 15 minutes.",
  not_in_zernio:
    "Zernio no longer has this account. Connect it in Zernio again, then come back.",
  zernio_health: "Zernio cannot publish to this account right now. Reconnect it in Zernio, then try again.",
  zernio_unreachable: "Zernio did not answer. Try again in a few minutes.",
  changed: "The account changed in the meantime. Reload the page and try again.",
  unexpected: "Something went wrong. Try again in a few minutes.",
} satisfies Record<string, StaticMessageKey>;

export type SwitchReason = keyof typeof SWITCH_REASONS;

/** The words for a reason that came back from the server or in the URL. */
export function explainSwitchReason(value: unknown): StaticMessageKey {
  return typeof value === "string" && Object.hasOwn(SWITCH_REASONS, value)
    ? SWITCH_REASONS[value as SwitchReason]
    : SWITCH_REASONS.unexpected;
}
