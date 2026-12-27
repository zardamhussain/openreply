"use client";

import { useI18n } from "@/lib/i18n/provider";

export default function CampaignStatus({
  isActive,
  pendingNextReel,
}: {
  isActive: boolean;
  pendingNextReel: boolean;
}) {
  const { t } = useI18n();
  const [tone, text] = !isActive
    ? ["bg-surface-hover text-muted", t("Paused")]
    : pendingNextReel
      ? ["bg-warning/10 text-warning", t("Waiting for next reel")]
      : ["bg-success/10 text-success", t("Active")];

  return (
    <span
      className={`shrink-0 whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium ${tone}`}
    >
      {text}
    </span>
  );
}
