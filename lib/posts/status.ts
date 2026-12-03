import type { PublishingStatus } from "@/app/generated/prisma/client";

export function getPostStatus(
  statuses: PublishingStatus[],
): PublishingStatus | "PARTIAL" {
  if (!statuses.length) return "DRAFT";
  if (statuses.every((status) => status === statuses[0])) return statuses[0];
  if (statuses.includes("PUBLISHED")) return "PARTIAL";
  const precedence: PublishingStatus[] = [
    "PUBLICATION_UNKNOWN",
    "PUBLISHING",
    "PREPARING",
    "RETRY_PENDING",
    "FAILED",
    "SCHEDULED",
    "CANCELLED",
    "DRAFT",
  ];
  return precedence.find((status) => statuses.includes(status)) ?? "DRAFT";
}

export function publishingStatus(
  target: {
    status: PublishingStatus;
    provider: string;
    providerPostId: string | null;
  },
  scheduledAt: Date | null,
): PublishingStatus {
  if (
    target.status === "PUBLISHING" &&
    target.provider === "ZERNIO" &&
    target.providerPostId &&
    scheduledAt &&
    scheduledAt > new Date()
  )
    return "SCHEDULED";
  return target.status;
}
