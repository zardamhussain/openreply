type Publication = {
  status: string;
  provider: string;
  providerPostId: string | null;
  containerId: string | null;
  leaseUntil: Date | null;
  lastErrorCode: string | null;
};
export function canEditPost(targets: Publication[], scheduledAt: Date | null) {
  return targets.every((t) => {
    if (t.status === "CANCELLED" && t.lastErrorCode === "REMOTE_UNSCHEDULED")
      return true;
    if (t.leaseUntil && t.leaseUntil.getTime() > Date.now()) return false;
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
