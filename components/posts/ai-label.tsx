import { supportsAiLabel } from "@/lib/scheduler/media";
import type { StaticMessageKey } from "@/lib/i18n/core";
import { useI18n } from "@/lib/i18n/provider";

/** What the AI choice does on one destination, in the composer and on the details page. */
export function aiLabelNote(platform: string, provider: string): StaticMessageKey {
  if (!supportsAiLabel(platform, provider))
    return "Not available here. This post publishes without an AI label.";
  return platform === "YOUTUBE"
    ? "Sent as YouTube's altered or synthetic content disclosure"
    : "AI label requested";
}

export function AiLabelSwitch({
  checked,
  onChange,
  accounts,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  /** The selected destinations. */
  accounts: { id: string; username: string; platform: string; provider: string }[];
}) {
  const { t, label } = useI18n();
  return (
    <>
      <label className="flex cursor-pointer items-center justify-between gap-4 font-semibold">
        {t("AI-generated content")}
        <span className="relative inline-flex h-6 w-11 shrink-0">
          <input
            type="checkbox"
            role="switch"
            className="peer absolute inset-0 h-full w-full cursor-pointer appearance-none rounded-full border border-muted checked:border-accent checked:bg-accent"
            checked={checked}
            onChange={(e) => onChange(e.target.checked)}
            aria-describedby="ai-label-help"
          />
          <span
            aria-hidden="true"
            className="pointer-events-none absolute left-1 top-1 h-4 w-4 rounded-full bg-muted peer-checked:left-6 peer-checked:bg-accent-foreground"
          />
        </span>
      </label>
      <p id="ai-label-help" className="text-sm text-muted">
        {t(
          "Asks each platform to show its own AI label on the published post. Your caption stays the same. OpenReply cannot change this after publishing.",
        )}
      </p>
      {checked && accounts.length > 0 && (
        <ul className="space-y-1 text-sm">
          {accounts.map((a) => (
            <li
              key={a.id}
              className={
                "break-words" +
                (supportsAiLabel(a.platform, a.provider) ? "" : " text-warning")
              }
            >
              {label(a.platform)} · @{a.username} ·{" "}
              {t(aiLabelNote(a.platform, a.provider))}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
