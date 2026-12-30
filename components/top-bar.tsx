"use client";

/**
 * Top Bar
 *
 * Page title, mobile hamburger, and connection status.
 */

import type { StaticMessageKey } from "@/lib/i18n";
import { useI18n } from "@/lib/i18n/provider";
import ThemeToggle from "@/components/theme-toggle";
import Link from "next/link";
import { usePathname } from "next/navigation";

const pageTitles: Record<string, StaticMessageKey> = {
  "/dashboard": "Home",
  "/inbox": "Inbox",
  "/posts": "Posts",
  "/integrations": "API & MCP",
  "/campaigns/import": "Import campaigns",
  "/campaigns": "Campaigns",
  "/campaigns/new": "New Campaign",
  "/automations": "Campaigns",
  "/automations/new": "New Campaign",
  "/logs": "DM Logs",
  "/settings": "Settings",
  "/diagnostics": "Diagnostics",
};

interface TopBarProps {
  onMenuClick: () => void;
  menuOpen: boolean;
  /** The most recently connected account, on any platform. */
  accountUsername: string | null;
  accountCount: number;
}

export default function TopBar({
  onMenuClick,
  menuOpen,
  accountUsername,
  accountCount,
}: TopBarProps) {
  const { t } = useI18n();
  const pathname = usePathname();
  const title: StaticMessageKey = pageTitles[pathname] ?? (
    pathname.endsWith("/edit") ? "Edit campaign"
      : pathname.startsWith("/campaigns/") ? "Campaign details"
      : pathname.startsWith("/posts/") ? "Posts" : "Home"
  );

  return (
    <header
      className="sticky top-0 z-30 flex items-center justify-between gap-3 px-4 lg:px-8 border-b border-border bg-background"
      // Installed to the home screen the app starts at the very top of the
      // display, so without this the title sits under the clock and battery.
      // The inset is 0 in a browser tab and on desktop.
      style={{
        height: "calc(4rem + env(safe-area-inset-top))",
        paddingTop: "env(safe-area-inset-top)",
      }}
    >
      <div className="flex min-w-0 items-center gap-3 sm:gap-4">
        <button
          type="button"
          onClick={onMenuClick}
          className="lg:hidden inline-grid h-9 w-9 shrink-0 place-items-center rounded text-muted hover:bg-surface-hover hover:text-foreground"
          aria-label={t("Menu")}
          aria-expanded={menuOpen}
          aria-controls="sidebar"
        >
          {/* An icon, so the menu can be found in any interface language. */}
          <svg
            viewBox="0 0 24 24"
            aria-hidden="true"
            className="h-5 w-5 fill-none stroke-current"
            strokeWidth="1.75"
            strokeLinecap="round"
          >
            <path d="M4 7h16M4 12h16M4 17h16" />
          </svg>
        </button>
        <h1 className="truncate text-base font-semibold sm:text-lg">{t(title)}</h1>
      </div>

      <div className="flex min-w-0 items-center gap-2 sm:gap-3">
        {accountCount > 0 ? (
          <p className="truncate text-sm text-muted">
            {accountCount > 1
              ? t("{count} accounts", { count: accountCount })
              : `@${accountUsername}`}
          </p>
        ) : (
          // Nothing is connected on either platform, so offer both. A phone
          // header has room for one, and Settings lists them all.
          <>
            <Link
              href="/settings"
              className="sm:hidden shrink-0 whitespace-nowrap text-sm font-medium px-3 py-1.5 rounded bg-accent text-accent-foreground hover:bg-accent-hover"
            >
              {t("Connect")}
            </Link>
            <div className="hidden shrink-0 items-center gap-2 sm:flex">
              <a
                href="/api/threads/connect"
                className="whitespace-nowrap text-sm font-medium px-3 py-1.5 rounded bg-accent text-accent-foreground hover:bg-accent-hover"
              >
                {t("Connect Threads")}
              </a>
              <a
                href="/api/instagram/connect?publishing=1"
                className="whitespace-nowrap text-sm font-medium px-3 py-1.5 rounded border border-border text-foreground hover:border-accent/40"
              >
                {t("Connect Instagram")}
              </a>
            </div>
          </>
        )}
        <ThemeToggle />
      </div>
    </header>
  );
}
