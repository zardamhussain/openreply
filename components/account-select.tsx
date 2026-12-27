"use client";

import { useI18n } from "@/lib/i18n/provider";


export interface AccountOption {
  id: string;
  username: string;
  platformUserId: string;
  platform?: "INSTAGRAM" | "THREADS" | "YOUTUBE";
  name?: string | null;
}

/** What pages read from GET /api/accounts to fill the selector. */
export interface AccountsResponse {
  success: boolean;
  data: { socialAccounts: AccountOption[] };
}

interface AccountSelectProps {
  accounts: AccountOption[];
  value: string;
  onChange: (value: string) => void;
  includeAll?: boolean;
  label?: string;
}

export default function AccountSelect({
  accounts,
  value,
  onChange,
  includeAll = true,
  label,
}: AccountSelectProps) {
  const { t, label: platformLabel } = useI18n();
  return (
    <label className="flex flex-col gap-2 text-sm">
      <span className="text-xs font-semibold uppercase tracking-wide text-muted">
        {label ?? t("Account")}
      </span>
      <select
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className="min-w-52 rounded-xl border border-border bg-surface px-3 py-2 text-sm text-foreground outline-none transition-colors focus:border-accent/40"
      >
        {includeAll && <option value="all">{t("All accounts")}</option>}
        {accounts.map((account) => (
          <option key={account.id} value={account.id}>
            {`${platformLabel(account.platform ?? "INSTAGRAM")} · @${account.username}`}
          </option>
        ))}
      </select>
    </label>
  );
}
