type Publication = {
  status: string;
  provider: string;
  providerPostId: string | null;
  containerId: string | null;
  leaseUntil: Date | null;
  lastErrorCode: string | null;
  switchStartedAt: Date | null;
};

/**
 * `lastErrorCode` of a failed post that certainly never went out and that
 * nothing will send any more, so it can be edited like a draft.
 */
export const NOT_PUBLISHED = { late: "HELD_UP", duplicate: "DUPLICATE_CONTENT" } as const;
const notPublished: string[] = Object.values(NOT_PUBLISHED);

export function canEditPost(targets: Publication[], scheduledAt: Date | null) {
  return targets.every((t) => {
    if (t.status === "CANCELLED" && t.lastErrorCode === "REMOTE_UNSCHEDULED")
      return true;
    if (t.leaseUntil && t.leaseUntil.getTime() > Date.now()) return false;
    if (t.status === "FAILED" && t.lastErrorCode && notPublished.includes(t.lastErrorCode))
      return true;
    // Held up by a switch. With an ID, Zernio is asked where the post stands
    // before anything is changed. Without an ID and a container, Zernio was
    // never asked to publish it.
    if (t.switchStartedAt && t.provider === "ZERNIO") {
      if (t.status === "PUBLISHING" && t.providerPostId) return true;
      if (t.status === "RETRY_PENDING" && !t.providerPostId && !t.containerId) return true;
    }
    if (
      (t.status === "DRAFT" || t.status === "SCHEDULED") &&
      !t.providerPostId &&
      !t.containerId
    )
      return true;
    return (
      t.provider === "ZERNIO" &&
      t.status === "PUBLISHING" &&
      !!t.providerPostId &&
      !!scheduledAt &&
      scheduledAt.getTime() > Date.now()
    );
  });
}
