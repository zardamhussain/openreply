"use client";

import { useI18n } from "@/lib/i18n/provider";
import { describeDelivery } from "@/lib/provider-errors/describe";

/** Why a delivery failed, in one sentence, with the provider's codes on demand. */
export default function DeliveryFailure(
  props: Parameters<typeof describeDelivery>[0]
) {
  const { t } = useI18n();
  const { sentence, detail, latest } = describeDelivery(props);
  return (
    <div className="text-xs">
      <p className="text-foreground">{t(sentence)}</p>
      {detail && (
        <details className="mt-1 text-muted">
          <summary className="cursor-pointer hover:text-foreground">
            {t("Details")}
          </summary>
          <p className="mt-1 break-words">{detail}</p>
          {latest && (
            <p className="mt-1 break-words">
              {t("Attempt {attempt}: {codes}", latest)}
            </p>
          )}
        </details>
      )}
    </div>
  );
}
