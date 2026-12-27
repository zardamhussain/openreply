"use client";

/**
 * Campaigns List Page
 *
 * One card per campaign: name, status and results. Everything else is in the
 * card's menu or on the campaign page.
 */

import { useI18n } from "@/lib/i18n/provider";
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import AccountSelect, { type AccountOption, type AccountsResponse } from "@/components/account-select";
import ActionMenu from "@/components/action-menu";
import CampaignStatus from "@/components/campaign-status";
import { fetchApi, peekApi } from "@/lib/api-cache";
import {
  deleteCampaign,
  duplicateCampaign,
  setCampaignActive,
} from "@/lib/campaigns/requests";

interface Campaign {
  id: string;
  name: string;
  postUrl: string | null;
  pendingNextReel: boolean;
  keywords: string[];
  dmMessage: string;
  isActive: boolean;
  analytics: {
    sent: number;
    failed: number;
    clicks: number;
    ctr: number;
  };
}

type CampaignsResponse = { success: boolean; data: Campaign[] };

export default function CampaignsPage() {
  const { t, label, locale } = useI18n();
  const [cached] = useState(() =>
    peekApi<CampaignsResponse>("/api/automations")
  );
  const [automations, setAutomations] = useState<Campaign[]>(
    cached?.data ?? []
  );
  const [accounts, setAccounts] = useState<AccountOption[]>(
    () => peekApi<AccountsResponse>("/api/accounts")?.data.socialAccounts ?? []
  );
  const [selectedAccountId, setSelectedAccountId] = useState("all");
  const [loading, setLoading] = useState(!cached);
  const [actionFailed, setActionFailed] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<"all" | "active" | "paused">(
    "all"
  );

  const fetchAutomations = useCallback(async () => {
    try {
      const params = new URLSearchParams();
      if (selectedAccountId !== "all") {
        params.set("socialAccountId", selectedAccountId);
      }
      const data = await fetchApi<CampaignsResponse>(
        `/api/automations${params.size ? `?${params}` : ""}`
      );
      if (data.success) setAutomations(data.data);
    } catch (err) {
      console.error("Failed to fetch campaigns:", err);
    } finally {
      setLoading(false);
    }
  }, [selectedAccountId]);

  useEffect(() => {
    fetchApi<AccountsResponse>("/api/accounts")
      .then((payload) => {
        if (payload.success) setAccounts(payload.data.socialAccounts ?? []);
      })
      .catch(console.error);
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void fetchAutomations();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [fetchAutomations]);

  function handleAccountChange(accountId: string) {
    setLoading(true);
    setSelectedAccountId(accountId);
  }

  async function run(action: () => Promise<void>) {
    setActionFailed(false);
    try {
      await action();
    } catch (err) {
      console.error("Campaign action failed:", err);
      setActionFailed(true);
    }
  }

  const toggleActive = (campaign: Campaign) =>
    run(async () => {
      await setCampaignActive(campaign.id, !campaign.isActive);
      setAutomations((prev) =>
        prev.map((c) =>
          c.id === campaign.id ? { ...c, isActive: !campaign.isActive } : c
        )
      );
    });

  const copyPostUrl = (campaign: Campaign, postUrl: string) =>
    run(async () => {
      await navigator.clipboard.writeText(postUrl);
      setCopiedId(campaign.id);
      window.setTimeout(
        () => setCopiedId((id) => (id === campaign.id ? null : id)),
        1500
      );
    });

  const duplicate = (campaign: Campaign) =>
    run(async () => {
      await duplicateCampaign(campaign.id);
      await fetchAutomations();
    });

  function remove(campaign: Campaign) {
    if (!confirm(t("Delete this campaign? This cannot be undone."))) return;
    void run(async () => {
      await deleteCampaign(campaign.id);
      setAutomations((prev) => prev.filter((c) => c.id !== campaign.id));
    });
  }

  if (loading) {
    return (
      <div className="space-y-3">
        {[...Array(5)].map((_, i) => (
          <div key={i} className="panel rounded h-[4.5rem]" />
        ))}
      </div>
    );
  }

  const query = search.trim().toLowerCase();
  const filtered = automations.filter((a) => {
    if (statusFilter === "active" && !a.isActive) return false;
    if (statusFilter === "paused" && a.isActive) return false;
    if (!query) return true;
    return (
      a.name.toLowerCase().includes(query) ||
      a.keywords.some((k) => k.toLowerCase().includes(query)) ||
      a.dmMessage.toLowerCase().includes(query)
    );
  });

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <p className="text-sm text-muted">
            {filtered.length !== automations.length
              ? t("{count} of {total} campaigns", { count: filtered.length, total: automations.length })
              : t(automations.length === 1 ? "{count} campaign" : "{count} campaigns", { count: automations.length })}
          </p>
        </div>
        <div className="flex flex-wrap items-end gap-3">
          {accounts.length > 1 && (
            <AccountSelect
              accounts={accounts}
              value={selectedAccountId}
              onChange={handleAccountChange}
            />
          )}
          <Link
            href="/campaigns/import"
            className="flex-1 rounded border border-border px-4 py-2 text-center text-sm font-medium text-muted hover:text-foreground sm:flex-none"
          >
            {t("Import")}
          </Link>
          <Link
            href="/campaigns/new"
            className="flex-1 rounded bg-accent px-4 py-2 text-center text-sm font-medium text-accent-foreground hover:bg-accent-hover sm:flex-none"
          >
            {t("New Campaign")}
          </Link>
        </div>
      </div>

      {/* Search + status filter */}
      {automations.length > 0 && (
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            aria-label={t("Search campaigns by name, keyword, or message…")}
            placeholder={t("Search campaigns by name, keyword, or message…")}
            className="w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-foreground placeholder:text-muted focus:border-accent/40 focus:outline-none"
          />
          <div className="inline-flex shrink-0 rounded-lg bg-surface p-1">
            {(["all", "active", "paused"] as const).map((s) => (
              <button
                key={s}
                type="button"
                aria-pressed={statusFilter === s}
                onClick={() => setStatusFilter(s)}
                className={`rounded-md px-3 py-1.5 text-sm capitalize transition-colors ${
                  statusFilter === s
                    ? "bg-background font-medium text-foreground ring-1 ring-accent/40"
                    : "text-muted hover:text-foreground"
                }`}
              >
                {label(s)}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Empty state */}
      {automations.length === 0 && (
        <div className="panel rounded p-8 text-center sm:p-12">
          <h3 className="text-lg font-semibold mb-2">{t("No campaigns yet")}</h3>
          <p className="text-sm text-muted mb-6 max-w-sm mx-auto">
            {t("Create your first comment-to-DM campaign to turn a post or reel into a measurable conversation flow.")}
          </p>
          <Link
            href="/campaigns/new"
            className="inline-flex items-center gap-2 px-5 py-2.5 rounded bg-accent text-sm font-semibold text-accent-foreground hover:bg-accent-hover transition-colors"
          >
            {t("Create Campaign")}
          </Link>
        </div>
      )}

      {/* No matches for the current filter */}
      {automations.length > 0 && filtered.length === 0 && (
        <div className="panel rounded p-8 text-center text-sm text-muted">
          {t("No campaigns match your search.")}
        </div>
      )}

      {actionFailed && (
        <p role="alert" className="text-sm text-error">
          {t("That did not work. Please try again.")}
        </p>
      )}

      {/* Campaign cards */}
      <ul className="space-y-3">
        {filtered.map((campaign) => (
          <li
            key={campaign.id}
            // The name's link covers the card, so the ring goes around the card.
            className="panel relative flex items-center gap-3 rounded py-3 pl-4 pr-2 hover:border-border-hover has-[a:focus-visible]:outline-2 has-[a:focus-visible]:outline-offset-2 has-[a:focus-visible]:outline-accent"
          >
            <div className="flex min-w-0 flex-1 flex-col gap-x-6 gap-y-2 md:flex-row md:items-center md:justify-between">
              <div className="flex min-w-0 items-center gap-2">
                <h3 className="min-w-0 truncate text-sm font-semibold">
                  <Link
                    href={`/campaigns/${campaign.id}`}
                    className="outline-none after:absolute after:inset-0"
                  >
                    {campaign.name}
                  </Link>
                </h3>
                <CampaignStatus {...campaign} />
              </div>
              <p className="flex shrink-0 flex-wrap gap-x-4 gap-y-1 text-sm tabular-nums text-muted">
                {campaign.analytics.failed > 0 && (
                  <span className="order-last text-error md:order-none">
                    {t("{count} failed", { count: campaign.analytics.failed.toLocaleString(locale) })}
                  </span>
                )}
                <span>
                  {t("{count} sent", { count: campaign.analytics.sent.toLocaleString(locale) })}
                </span>
                <span>
                  {t("{count} clicks", { count: campaign.analytics.clicks.toLocaleString(locale) })}
                </span>
                <span className="font-medium text-foreground">
                  {campaign.analytics.ctr}
                  {t("% CTR")}
                </span>
              </p>
            </div>
            {/* Above the link that covers the card. */}
            <div className="relative z-10 has-[[aria-expanded=true]]:z-20">
              <ActionMenu
                subject={campaign.name}
                actions={[
                  {
                    label: campaign.isActive ? t("Stop") : t("Resume"),
                    onSelect: () => void toggleActive(campaign),
                  },
                  { label: t("Edit"), href: `/campaigns/${campaign.id}/edit` },
                  ...(campaign.postUrl
                    ? [
                        {
                          label:
                            copiedId === campaign.id
                              ? t("Copied!")
                              : t("Copy URL"),
                          keepOpen: true,
                          onSelect: () =>
                            void copyPostUrl(campaign, campaign.postUrl!),
                        },
                      ]
                    : []),
                  {
                    label: t("Duplicate"),
                    onSelect: () => void duplicate(campaign),
                  },
                  {
                    label: t("Delete"),
                    danger: true,
                    onSelect: () => remove(campaign),
                  },
                ]}
              />
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}
