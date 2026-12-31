"use client";

import type { StaticMessageKey } from "@/lib/i18n";
import { useI18n } from "@/lib/i18n/provider";
import { explainSwitchReason } from "@/lib/instagram/switch-reasons";
import { useSearchParams } from "next/navigation";
import { Notice, type NoticeTone } from "@/components/connect-notice";

type Tone = NoticeTone;

const MESSAGES: Record<string, { tone: Tone; title: StaticMessageKey; detail: StaticMessageKey }> = {
  denied: {
    tone: "warning",
    title: "Instagram connection cancelled",
    detail:
      "You declined the permission prompt on Instagram. Start again and accept all requested permissions.",
  },
  invalid: {
    tone: "error",
    title: "Instagram connection expired",
    detail:
      "The login link was missing or older than 10 minutes. Click Connect Instagram to start a fresh attempt.",
  },
  forbidden: {
    tone: "error",
    title: "Not permitted",
    detail:
      "Only workspace owners and admins can connect an Instagram account.",
  },
  already_connected: {
    tone: "warning",
    title: "Account already connected",
    detail:
      "That Instagram account is connected to another workspace. Disconnect it there first, or connect a different account.",
  },
  on_zernio: {
    tone: "warning",
    title: "This account is already connected through Zernio",
    detail:
      "Nothing was changed. To run it through your own Meta app, press “Switch to Meta” on the account below. Its campaigns and logs stay.",
  },
  no_accounts: {
    tone: "warning",
    title: "No Instagram account was shared",
    detail:
      "Start again and choose the business portfolio that owns the Instagram account, then the account itself. You need full control of that portfolio, and it must not be the one that owns your Meta app. The account has to be a Business or Creator account.",
  },
};

/** Results that name permissions or accounts under the explanation. */
const LISTS: Record<
  string,
  { tone: Tone; title: StaticMessageKey; detail: StaticMessageKey; from: string }
> = {
  missing_permissions: {
    tone: "error",
    title: "Permissions missing",
    detail:
      "Meta did not grant everything OpenReply needs, so nothing was connected. Start again and leave every permission on. If your Meta app only has Standard Access, choose the Facebook option and log in as a person who has a role on the app and full control of the business portfolio that owns the Instagram account. Check that the login configuration of your Meta app lists these permissions:",
    from: "missing",
  },
  limited: {
    tone: "warning",
    title: "Instagram connected, with limits",
    detail:
      "These permissions were not granted, so publishing or statistics that need them will not work. Add them to the login configuration of your Meta app, then connect again:",
    from: "missing",
  },
  messages_off: {
    tone: "warning",
    title: "Instagram connected, but messages are blocked",
    detail:
      "Turn on “Allow access to messages” for this account in the settings of the Instagram app. Until then Instagram refuses every DM:",
    from: "username",
  },
};

function NameList({ names }: { names: string[] }) {
  return (
    <ul className="mt-2 space-y-1">
      {names.map((name) => (
        <li key={name} className="font-mono text-xs break-words">
          {name}
        </li>
      ))}
    </ul>
  );
}

export function InstagramConnectNotice() {
  const { t } = useI18n();
  const searchParams = useSearchParams();
  const status = searchParams.get("instagram");

  if (!status) return null;

  if (status === "misconfigured") {
    const missing = (searchParams.get("missing") ?? "")
      .split(",")
      .filter(Boolean);

    return (
      <Notice tone="error" title={t("Instagram app not configured")}>
        <p>
          {t("Set")}{" "}
          {missing.length > 0
            ? t("these environment variables")
            : t("the required environment variables")}{" "}
          {t("and restart the server:")}
        </p>
        {missing.length > 0 && <NameList names={missing} />}
        <p className="mt-2">
          {t("See")} <span className="font-mono text-xs">docs/setup.md</span> {t("for how to obtain each value. Note that")}{" "}
          <span className="font-mono text-xs">ENCRYPTION_KEY</span> {t("must be a 64-character hex string.")}
        </p>
      </Notice>
    );
  }

  if (status === "failed") {
    const reason = searchParams.get("reason");

    return (
      <Notice tone="error" title={t("Instagram connection failed")}>
        <p>
          {t("Instagram accepted the login but the connection could not be completed. This is usually a mismatched redirect URI or an app that is missing the required permissions.")}
        </p>
        {reason && (
          <p className="mt-2 font-mono text-xs break-words opacity-80">
            {reason}
          </p>
        )}
      </Notice>
    );
  }

  if (status === "switched") {
    const values = { username: searchParams.get("username") ?? "" };
    const toMeta = searchParams.get("to") === "meta";
    return (
      <Notice
        tone="success"
        title={
          toMeta
            ? t("@{username} now runs through Meta", values)
            : t("@{username} runs through Zernio again", values)
        }
      >
        <p>
          {t("Campaigns, logs and scheduled posts moved with it. Leave a test comment from another account to see it answer.")}
        </p>
      </Notice>
    );
  }

  if (status === "switch_failed") {
    const reason = searchParams.get("reason");
    const names = searchParams.getAll("name");
    return (
      <Notice tone="error" title={t(reason === "changed" ? "The account was not switched." : "Not switched. Zernio is still in charge.")}>
        <p>{t(explainSwitchReason(reason))}</p>
        {names.length > 0 && <NameList names={names} />}
      </Notice>
    );
  }

  const list = LISTS[status];
  if (list) {
    const names = (searchParams.get(list.from) ?? "").split(",").filter(Boolean);
    return (
      <Notice tone={list.tone} title={t(list.title)}>
        <p>{t(list.detail)}</p>
        <NameList
          names={list.from === "username" ? names.map((n) => `@${n}`) : names}
        />
      </Notice>
    );
  }

  const known = MESSAGES[status];
  if (!known) return null;

  return (
    <Notice tone={known.tone} title={t(known.title)}>
      <p>{t(known.detail)}</p>
    </Notice>
  );
}
