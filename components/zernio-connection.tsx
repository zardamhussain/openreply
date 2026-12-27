"use client";

import { useI18n } from "@/lib/i18n/provider";
import { useCallback, useEffect, useState } from "react";
import { zernioLink } from "@/lib/zernio-links";

type ZernioAccount = {
  id: string;
  username: string;
  platformUserId: string;
  connected?: boolean;
};
type ZernioPlatformKey = "instagram" | "threads" | "youtube";

export type ConnectionData = {
  id: string;
  label?: string | null;
  profileId?: string | null;
  webhookReady?: boolean;
  profiles: { id: string; name: string }[];
  accounts: ZernioAccount[];
  threadsAccounts: ZernioAccount[];
  youtubeAccounts: ZernioAccount[];
  error?: string | null;
};

type ConnectionList = { configured: boolean; connections: ConnectionData[] };

// What the user is editing for one connection.
export type Draft = { label: string; profileId: string };

type Act = (args: {
  path?: string;
  method: string;
  body?: unknown;
}) => Promise<void>;

/**
 * The accounts Zernio holds for one platform in this profile, each with the
 * action that imports it into OpenReply.
 */
function ZernioAccountList({
  title,
  empty,
  connectLabel,
  note,
  platform,
  accounts,
  connectionId,
  busy,
  onAct,
}: {
  title: string;
  empty: string;
  connectLabel: string;
  note: string;
  platform: ZernioPlatformKey;
  accounts: ZernioAccount[];
  connectionId: string;
  busy: boolean;
  onAct: Act;
}) {
  const { t } = useI18n();
  return (
    <div className="rounded-lg border border-border bg-surface/50 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs font-semibold uppercase tracking-wide text-muted">
          {title}
        </p>
        <button
          type="button"
          disabled={busy}
          onClick={() =>
            void onAct({
              path: "connect",
              method: "POST",
              body: { connectionId, platform },
            })
          }
          className="rounded-md border border-border bg-surface px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:border-border-hover disabled:opacity-50"
        >
          {connectLabel}
        </button>
      </div>

      {accounts.length > 0 ? (
        <div className="mt-2.5 divide-y divide-border/60">
          {accounts.map((a) => (
            <div
              key={a.id}
              className="flex flex-wrap items-center justify-between gap-2 py-2 first:pt-0 last:pb-0 text-sm"
            >
              <span className="font-medium text-foreground">@{a.username}</span>
              {a.connected ? (
                <span className="rounded-full bg-success/15 px-2.5 py-0.5 text-xs font-medium text-success">
                  {t("Connected")}
                </span>
              ) : (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    void onAct({
                      path: "accounts",
                      method: "POST",
                      body: { connectionId, accountId: a.id, platform },
                    })
                  }
                  className="rounded-md border border-accent/40 bg-accent/10 px-2.5 py-1 text-xs font-medium text-accent transition-colors hover:bg-accent/15 disabled:opacity-50"
                >
                  {t("Use in OpenReply")}
                </button>
              )}
            </div>
          ))}
        </div>
      ) : (
        <p className="mt-2 text-xs text-muted">{empty}</p>
      )}
      <p className="mt-2 text-[11px] leading-4 text-muted">{note}</p>
    </div>
  );
}

/**
 * One Zernio connection: collapsible summary row when configured, expanding
 * into its accounts and key/profile settings.
 */
export function ZernioConnectionCard({
  connection,
  draft,
  busy,
  expanded,
  onToggle,
  onDraftChange,
  onAct,
}: {
  connection: ConnectionData;
  draft: Draft;
  busy: boolean;
  expanded?: boolean;
  onToggle?: () => void;
  onDraftChange: (draft: Draft) => void;
  onAct: Act;
}) {
  const { t } = useI18n();
  const [localExpanded, setLocalExpanded] = useState(!connection.webhookReady);
  const isOpen = expanded ?? localExpanded;
  const toggle = onToggle ?? (() => setLocalExpanded((open) => !open));

  const profileName = connection.profiles.find(
    (p) => p.id === connection.profileId
  )?.name;
  const title = draft.label.trim() || profileName || t("Zernio connection");

  const connectedAccounts = [
    ...connection.accounts
      .filter((a) => a.connected)
      .map((a) => ({ key: `ig-${a.id}`, username: a.username, platform: "IG" })),
    ...connection.threadsAccounts
      .filter((a) => a.connected)
      .map((a) => ({
        key: `th-${a.id}`,
        username: a.username,
        platform: "Threads",
      })),
    ...connection.youtubeAccounts
      .filter((a) => a.connected)
      .map((a) => ({ key: `yt-${a.id}`, username: a.username, platform: "YT" })),
  ];

  const hasChanges =
    draft.label.trim() !== (connection.label ?? "").trim() ||
    draft.profileId !== (connection.profileId ?? "");
  const needsSetup = !connection.webhookReady || draft.profileId !== connection.profileId;

  return (
    <div
      className={`rounded-xl border transition-colors ${
        connection.error
          ? "border-error/40 bg-error/5"
          : !connection.webhookReady
            ? "border-warning/40 bg-warning/5"
            : "border-border bg-surface/30"
      }`}
    >
      {/* Compact scannable header */}
      <button
        type="button"
        onClick={toggle}
        aria-expanded={isOpen}
        className="flex w-full items-start justify-between gap-3 p-4 text-left"
      >
        <div className="min-w-0 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="truncate text-sm font-semibold text-foreground">
              {title}
            </span>
            {profileName && profileName !== title && (
              <span className="text-xs text-muted">· {profileName}</span>
            )}
            <span
              className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
                connection.error
                  ? "bg-error/15 text-error"
                  : connection.webhookReady
                    ? "bg-success/15 text-success"
                    : "bg-warning/15 text-warning"
              }`}
            >
              {connection.error
                ? "Connection error"
                : connection.webhookReady
                  ? t("Webhook ready")
                  : t("Setup needed")}
            </span>
          </div>

          {connection.error ? (
            <p className="text-xs text-error">
              {connection.error} — check or remove this key in Manage.
            </p>
          ) : connectedAccounts.length > 0 ? (
            <div className="flex flex-wrap gap-1.5">
              {connectedAccounts.map((a) => (
                <span
                  key={a.key}
                  className="rounded-md border border-border bg-surface px-2 py-0.5 text-xs text-muted"
                >
                  @{a.username}{" "}
                  <span className="text-[10px] opacity-70">{a.platform}</span>
                </span>
              ))}
            </div>
          ) : (
            <p className="text-xs text-muted">
              {connection.webhookReady
                ? "No social accounts imported yet — click Manage to connect accounts."
                : "Select a Zernio profile to finish setup."}
            </p>
          )}
        </div>

        <span className="shrink-0 rounded-md border border-border bg-surface px-2.5 py-1 text-xs font-medium text-muted">
          {isOpen ? "Hide" : "Manage"}
        </span>
      </button>

      {isOpen && (
        <div className="space-y-4 border-t border-border px-4 pb-4 pt-4">
          {/* Accounts section first when already configured */}
          {connection.webhookReady && (
            <div className="space-y-2.5">
              <p className="text-xs font-semibold text-foreground">
                Social accounts in this Zernio key
              </p>
              <div className="grid gap-3 md:grid-cols-3">
                <ZernioAccountList
                  title={t("Instagram accounts")}
                  empty={t("No Instagram account in this profile yet.")}
                  connectLabel="+ Connect"
                  note="Return here to import after connecting. Keep Zernio automations off to avoid double sends."
                  platform="instagram"
                  accounts={connection.accounts}
                  connectionId={connection.id}
                  busy={busy}
                  onAct={onAct}
                />
                <ZernioAccountList
                  title={t("Threads accounts")}
                  empty={t("No Threads account is connected to this Zernio profile yet.")}
                  connectLabel="+ Connect"
                  note="Threads campaigns reply publicly. Keep Zernio automations off to avoid double replies."
                  platform="threads"
                  accounts={connection.threadsAccounts}
                  connectionId={connection.id}
                  busy={busy}
                  onAct={onAct}
                />
                <ZernioAccountList
                  title={t("YouTube channels")}
                  empty={t("No YouTube channel is connected to this Zernio profile yet.")}
                  connectLabel="+ Connect"
                  note="Publishes one video per post with the title, visibility, and category from the composer."
                  platform="youtube"
                  accounts={connection.youtubeAccounts}
                  connectionId={connection.id}
                  busy={busy}
                  onAct={onAct}
                />
              </div>
            </div>
          )}

          {/* Key & profile settings */}
          <form
            className="space-y-3 rounded-lg border border-border/80 bg-surface/40 p-3"
            onSubmit={(e) => {
              e.preventDefault();
              void onAct({
                method: "PUT",
                body: {
                  connectionId: connection.id,
                  profileId: draft.profileId,
                  label: draft.label,
                },
              });
            }}
          >
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label
                  htmlFor={`zernio-label-${connection.id}`}
                  className="block text-xs font-medium text-muted"
                >
                  {t("Connection name")}
                </label>
                <input
                  id={`zernio-label-${connection.id}`}
                  value={draft.label}
                  onChange={(e) =>
                    onDraftChange({ ...draft, label: e.target.value })
                  }
                  placeholder={t("e.g. photogpt")}
                  maxLength={120}
                  className="mt-1 w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-foreground focus:border-accent/40 focus:outline-none"
                />
              </div>
              <div>
                <label
                  htmlFor={`zernio-profile-${connection.id}`}
                  className="block text-xs font-medium text-muted"
                >
                  {t("Zernio profile")}
                </label>
                <select
                  id={`zernio-profile-${connection.id}`}
                  value={draft.profileId}
                  onChange={(e) =>
                    onDraftChange({ ...draft, profileId: e.target.value })
                  }
                  required
                  className="mt-1 w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-foreground focus:border-accent/40 focus:outline-none"
                >
                  <option value="">{t("Select a profile")}</option>
                  {connection.profiles.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
                {!connection.profiles.length && (
                  <p className="mt-1 text-xs text-warning">
                    {t("Create a profile in Zernio, then refresh this page.")}
                  </p>
                )}
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
              <div className="flex flex-wrap items-center gap-2">
                {needsSetup || hasChanges ? (
                  <button
                    type="submit"
                    disabled={busy || !draft.profileId}
                    className="rounded-lg bg-accent px-3.5 py-2 text-xs font-medium text-accent-foreground transition-colors hover:bg-accent-hover disabled:opacity-50"
                  >
                    {busy
                      ? t("Configuring…")
                      : needsSetup
                        ? t("Save profile and configure webhook")
                        : "Save changes"}
                  </button>
                ) : (
                  <button
                    type="submit"
                    disabled={busy || !draft.profileId}
                    className="rounded-lg border border-border bg-surface px-3 py-1.5 text-xs font-medium text-muted transition-colors hover:text-foreground disabled:opacity-50"
                  >
                    {busy ? t("Configuring…") : t("Repair webhook connection")}
                  </button>
                )}
              </div>

              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  if (
                    confirm(
                      t(
                        "Remove the Zernio key and this OpenReply webhook? Disconnect its Instagram accounts from OpenReply first."
                      )
                    )
                  ) {
                    void onAct({
                      method: "DELETE",
                      body: { connectionId: connection.id },
                    });
                  }
                }}
                className="text-xs text-error/80 underline underline-offset-4 hover:text-error disabled:opacity-50"
              >
                {t("Remove Zernio connection")}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}

function AddZernioKeyForm({
  apiKey,
  label,
  busy,
  canCancel,
  onApiKeyChange,
  onLabelChange,
  onCancel,
  onSubmit,
}: {
  apiKey: string;
  label: string;
  busy: boolean;
  canCancel: boolean;
  onApiKeyChange: (value: string) => void;
  onLabelChange: (value: string) => void;
  onCancel: () => void;
  onSubmit: () => void;
}) {
  const { t } = useI18n();
  return (
    <div className="rounded-xl border border-accent/30 bg-accent/5 p-4">
      <p className="text-sm font-semibold text-foreground">
        {t("Add a Zernio connection")}
      </p>
      <p className="mt-1 text-xs text-muted">
        {t(
          "Use an unrestricted, read-write key with Inbox access. OpenReply registers a webhook for this workspace. The key is encrypted and never shown again."
        )}
      </p>
      <form
        className="mt-3 space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          onSubmit();
        }}
      >
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <label
              className="block text-xs font-medium text-muted"
              htmlFor="zernio-new-label"
            >
              {t("Connection name")}{" "}
              <span className="font-normal opacity-75">(optional)</span>
            </label>
            <input
              id="zernio-new-label"
              value={label}
              onChange={(e) => onLabelChange(e.target.value)}
              placeholder={t("e.g. photogpt")}
              maxLength={120}
              className="mt-1 w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-foreground focus:border-accent/40 focus:outline-none"
            />
          </div>
          <div>
            <label
              className="block text-xs font-medium text-muted"
              htmlFor="zernio-api-key"
            >
              {t("Zernio API key")}
            </label>
            <input
              id="zernio-api-key"
              type="password"
              autoComplete="off"
              value={apiKey}
              onChange={(e) => onApiKeyChange(e.target.value)}
              placeholder="Paste API key"
              required
              className="mt-1 w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-foreground focus:border-accent/40 focus:outline-none"
            />
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="submit"
            disabled={busy || !apiKey.trim()}
            className="rounded-lg bg-accent px-4 py-2 text-sm font-medium text-accent-foreground transition-colors hover:bg-accent-hover disabled:opacity-50"
          >
            {busy ? t("Saving…") : t("Save API key")}
          </button>
          {canCancel && (
            <button
              type="button"
              onClick={onCancel}
              className="rounded-lg border border-border bg-surface px-4 py-2 text-sm font-medium text-muted hover:text-foreground"
            >
              {t("Cancel")}
            </button>
          )}
        </div>
      </form>
    </div>
  );
}

export function ZernioConnection({ canManage }: { canManage: boolean }) {
  const { t } = useI18n();
  const [data, setData] = useState<ConnectionList | null>(null);
  const [apiKey, setApiKey] = useState("");
  const [newLabel, setNewLabel] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [adding, setAdding] = useState(false);
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  // The name and the profile belong to one connection, so both are kept per
  // connection id.
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});

  const applyConnections = useCallback((connections: ConnectionData[]) => {
    setData({ configured: connections.length > 0, connections });
    setDrafts((current) => {
      const next = { ...current };
      for (const connection of connections) {
        if (next[connection.id] === undefined) {
          next[connection.id] = {
            label: connection.label ?? "",
            profileId: connection.profileId ?? "",
          };
        }
      }
      return next;
    });
    setExpandedIds((current) => {
      const next = { ...current };
      for (const connection of connections) {
        if (next[connection.id] === undefined) {
          // Auto-expand cards that still need profile/webhook setup; keep ready cards compact.
          next[connection.id] = !connection.webhookReady;
        }
      }
      return next;
    });
  }, []);

  const refresh = useCallback(async () => {
    const response = await fetch("/api/zernio/settings", { cache: "no-store" });
    const result = await response.json();
    if (!result.success) throw new Error(result.error);
    applyConnections(result.data.connections ?? []);
  }, [applyConnections]);

  useEffect(() => {
    if (!canManage) return;
    void fetch("/api/zernio/settings", { cache: "no-store" })
      .then((r) => r.json())
      .then((result) => {
        if (!result.success) throw new Error(result.error);
        applyConnections(result.data.connections ?? []);
      })
      .catch((e) =>
        setError(e instanceof Error ? e.message : "Could not load connection.")
      );
  }, [canManage, applyConnections]);

  async function act({
    path = "settings",
    method,
    body,
  }: {
    path?: string;
    method: string;
    body?: unknown;
  }) {
    setBusy(true);
    setError("");
    try {
      const response = await fetch(`/api/zernio/${path}`, {
        method,
        headers: { "Content-Type": "application/json" },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      const result = await response.json();
      if (!result.success) throw new Error(result.error);
      setApiKey("");
      setNewLabel("");
      if (result.data?.authUrl) {
        window.location.assign(result.data.authUrl);
        return;
      }
      if (path === "accounts") {
        window.location.reload();
        return;
      }
      setAdding(false);
      await refresh();
    } catch (e) {
      setError(
        e instanceof Error ? e.message : t("Could not update connection.")
      );
    } finally {
      setBusy(false);
    }
  }

  const connections = data?.connections ?? [];

  return (
    <section
      id="zernio-connection"
      className="panel rounded p-4 sm:p-6"
      aria-labelledby="zernio-heading"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <h2 id="zernio-heading" className="text-base font-semibold">
              {t("Zernio connection")}
            </h2>
            {connections.length > 0 && (
              <span className="rounded-full bg-surface-hover px-2 py-0.5 text-xs font-medium text-muted">
                {connections.length} {connections.length === 1 ? "key" : "keys"}
              </span>
            )}
          </div>
          <p className="mt-1 text-sm text-muted">
            {t(
              "Connect Instagram and Threads accounts through Zernio. OpenReply registers the webhook and runs your campaigns on your own infrastructure."
            )}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3 text-xs">
          <a
            className="text-muted underline underline-offset-4 hover:text-foreground"
            href={zernioLink({
              path: "/signup",
              placement: "settings-signup",
            })}
            target="_blank"
            rel="noopener noreferrer"
          >
            {t("Get a Zernio API key")}
          </a>
          <a
            className="text-muted underline underline-offset-4 hover:text-foreground"
            href={zernioLink({
              path: "/pricing",
              placement: "settings-pricing",
            })}
            target="_blank"
            rel="noopener noreferrer"
          >
            {t("View pricing")}
          </a>
          {canManage && connections.length > 0 && !adding && (
            <button
              type="button"
              disabled={busy}
              onClick={() => setAdding(true)}
              className="rounded-lg bg-accent px-3 py-1.5 text-xs font-medium text-accent-foreground transition-colors hover:bg-accent-hover disabled:opacity-50"
            >
              + Add API key
            </button>
          )}
        </div>
      </div>

      {!canManage ? (
        <p className="mt-4 text-sm text-muted">
          {t("Ask your workspace owner or admin to configure Zernio.")}
        </p>
      ) : (
        <>
          {error && (
            <p
              role="alert"
              className="mt-4 rounded-lg border border-error/30 bg-error/5 p-3 text-sm text-error"
            >
              {error === "Could not load connection."
                ? t("Could not load connection.")
                : error}
            </p>
          )}

          {data === null && !error ? (
            <p className="mt-4 text-sm text-muted">Loading Zernio keys…</p>
          ) : (
            <div className="mt-4 space-y-3">
              {(adding || connections.length === 0) && (
                <AddZernioKeyForm
                  apiKey={apiKey}
                  label={newLabel}
                  busy={busy}
                  canCancel={connections.length > 0}
                  onApiKeyChange={setApiKey}
                  onLabelChange={setNewLabel}
                  onCancel={() => {
                    setAdding(false);
                    setApiKey("");
                    setNewLabel("");
                  }}
                  onSubmit={() =>
                    void act({
                      method: "POST",
                      body: {
                        apiKey: apiKey.trim(),
                        ...(newLabel.trim() ? { label: newLabel.trim() } : {}),
                      },
                    })
                  }
                />
              )}

              {connections.map((connection) => (
                <ZernioConnectionCard
                  key={connection.id}
                  connection={connection}
                  draft={drafts[connection.id] ?? { label: "", profileId: "" }}
                  busy={busy}
                  expanded={expandedIds[connection.id] ?? !connection.webhookReady}
                  onToggle={() =>
                    setExpandedIds((current) => ({
                      ...current,
                      [connection.id]: !(
                        current[connection.id] ?? !connection.webhookReady
                      ),
                    }))
                  }
                  onDraftChange={(draft) =>
                    setDrafts((current) => ({
                      ...current,
                      [connection.id]: draft,
                    }))
                  }
                  onAct={act}
                />
              ))}
            </div>
          )}
        </>
      )}
    </section>
  );
}
