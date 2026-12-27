"use client";

/**
 * Sidebar Navigation
 *
 * Text-only nav with active state and workspace section. Settings alone has an
 * icon: the interface language is changed there, so it has to be findable
 * without reading the current one.
 */

import { signOutAction, switchWorkspace } from "@/lib/actions";
import { useI18n } from "@/lib/i18n/provider";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { clearApiCache } from "@/lib/api-cache";
import { useEffect, useTransition } from "react";

const navItems = [
  { label: "Home", href: "/dashboard" },
  { label: "Inbox", href: "/inbox" },
  { label: "Posts", href: "/posts" },
  { label: "Campaigns", href: "/campaigns" },
  { label: "DM Logs", href: "/logs" },
] as const;

// Set up once, then rarely opened, so they sit apart from the daily pages.
const setupItems = [
  { label: "Settings", href: "/settings" },
  { label: "API & MCP", href: "/integrations" },
  { label: "Diagnostics", href: "/diagnostics" },
] as const;

interface SidebarProps {
  isOpen: boolean;
  onClose: () => void;
  workspaceName: string;
  currentWorkspaceId: string;
  workspaces: { id: string; name: string }[];
}

export default function Sidebar({
  isOpen,
  onClose,
  workspaceName,
  currentWorkspaceId,
  workspaces,
}: SidebarProps) {
  const { t } = useI18n();
  const pathname = usePathname();
  const [isPending, startTransition] = useTransition();

  // Only the phone drawer opens, so this never fires on a desktop.
  useEffect(() => {
    if (!isOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [isOpen, onClose]);

  function renderItem(
    item: (typeof navItems)[number] | (typeof setupItems)[number]
  ) {
    const isActive =
      pathname === item.href || pathname.startsWith(item.href + "/");
    return (
      <Link
        key={item.href}
        href={item.href}
        // These pages are a client shell with no server data, so the whole
        // route can be fetched ahead. Posts renders its list on the server.
        prefetch={item.href === "/posts" ? null : true}
        onClick={onClose}
        aria-current={isActive ? "page" : undefined}
        className={`
          flex items-center gap-2 px-3 py-2 rounded text-sm
          ${
            isActive
              ? "bg-surface-hover text-foreground font-medium"
              : "text-muted hover:text-foreground hover:bg-surface-hover"
          }
        `}
      >
        {t(item.label)}
        {item.href === "/settings" && (
          <svg
            viewBox="0 0 24 24"
            aria-hidden="true"
            className="h-4 w-4 fill-none stroke-current"
            strokeWidth="1.75"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <circle cx="12" cy="12" r="3" />
            <path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-2.9 1.2V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-2.9-1.2l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1A1.7 1.7 0 0 0 3.1 14H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.2-2.9l-.1-.1A2 2 0 1 1 7 4.2l.1.1A1.7 1.7 0 0 0 10 3.1V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 2.9 1.2l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0 1.2 2.9H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z" />
          </svg>
        )}
      </Link>
    );
  }

  return (
    <>
      {/* Mobile overlay */}
      {isOpen && (
        <div
          className="fixed inset-0 z-40 bg-black/60 lg:hidden"
          onClick={onClose}
        />
      )}

      <aside
        id="sidebar"
        className={`
          fixed top-0 left-0 z-50 h-dvh w-64 max-w-[85vw] shrink-0 bg-surface border-r border-border flex flex-col
          transition-[translate,visibility] duration-200 ease-out
          lg:h-full lg:translate-x-0 lg:static lg:z-auto
          ${isOpen ? "translate-x-0" : "-translate-x-full max-lg:invisible"}
        `}
      >
        {/* Same reason as the top bar: the drawer is full height, so the
            wordmark would otherwise land under the status bar. */}
        <div
          className="px-6 py-5 border-b border-border"
          style={{ paddingTop: "calc(1.25rem + env(safe-area-inset-top))" }}
        >
          <Link href="/dashboard" className="text-base font-semibold">
            OpenReply
          </Link>
        </div>

        <nav className="flex-1 px-3 py-4 space-y-1 overflow-y-auto">
          {navItems.map(renderItem)}
          <div className="pt-5 space-y-1">{setupItems.map(renderItem)}</div>
        </nav>

        <div className="px-5 py-4 border-t border-border">
          {workspaces.length > 1 ? (
            <select
              value={currentWorkspaceId}
              disabled={isPending}
              aria-label={t("Workspace")}
              onChange={(e) => {
                const workspaceId = e.target.value;
                startTransition(async () => {
                  await switchWorkspace(workspaceId);
                  clearApiCache();
                });
              }}
              className="w-full rounded border border-border bg-surface px-2 py-1.5 text-sm text-foreground"
            >
              {workspaces.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name}
                </option>
              ))}
            </select>
          ) : (
            <p className="text-sm text-foreground truncate">{workspaceName}</p>
          )}
          <button
            type="button"
            disabled={isPending}
            onClick={() => {
              clearApiCache();
              startTransition(() => signOutAction());
            }}
            className="mt-3 text-sm text-muted hover:text-foreground"
          >
            {t("Sign out")}
          </button>
        </div>
      </aside>
    </>
  );
}
