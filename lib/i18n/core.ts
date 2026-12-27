import type zhTW from "./zh-TW.json";

// Browser-safe half of the i18n module. The catalogs live in ./index and must
// stay out of client bundles: the server passes down the one it needs.
export type Locale = "en" | "zh-TW" | "pt-BR" | "ru";
export type MessageKey = keyof typeof zhTW;
export type Messages = Record<MessageKey, string>;

type Placeholders<S extends string> =
  S extends `${string}{${infer Name}}${infer Rest}`
    ? Name | Placeholders<Rest>
    : never;
export type StaticMessageKey = {
  [K in MessageKey]: [Placeholders<K>] extends [never] ? K : never;
}[MessageKey];
type MessageArgs<K extends MessageKey> = [Placeholders<K>] extends [never]
  ? []
  : [values: Record<Placeholders<K>, string | number>];

// English is the source language. Only application-owned copy belongs here;
// campaign messages, account names and API values are never translation keys.
const labels: Record<string, StaticMessageKey> = {
  ALL: "All",
  SENT: "Sent",
  FAILED: "Failed",
  PENDING: "Pending",
  SKIPPED_RATE_LIMIT: "Rate limited",
  SKIPPED_PLAN_LIMIT: "Plan limit",
  SKIPPED_DEDUP: "Dedup",
  OWNER: "Owner",
  ADMIN: "Admin",
  MEMBER: "Member",
  all: "All",
  active: "Active",
  paused: "Paused",
  waiting: "Waiting",
  delayed: "Delayed",
  failed: "Failed",
  Mon: "Mon",
  Tue: "Tue",
  Wed: "Wed",
  Thu: "Thu",
  Fri: "Fri",
  Sat: "Sat",
  Sun: "Sun",
  // Platform labels shown next to a post.
  INSTAGRAM: "Instagram",
  THREADS: "Threads",
  YOUTUBE: "YouTube",
  // Publishing and campaign states of a scheduled post.
  DRAFT: "Draft",
  SCHEDULED: "Scheduled",
  PREPARING: "Preparing",
  PUBLISHING: "Publishing",
  PUBLISHED: "Published",
  RETRY_PENDING: "Retry pending",
  PUBLICATION_UNKNOWN: "Publication unknown",
  CANCELLED: "Cancelled",
  PARTIAL: "Partly published",
  NOT_CONFIGURED: "Not configured",
  ACTIVATING: "Activating",
  ACTIVE: "Active",
  // Notes the overview API adds for accounts connected through Zernio.
  "Post reporting covers the 25 most recent Instagram posts.":
    "Post reporting covers the 25 most recent Instagram posts.",
  "Insights and follower history require the Zernio Analytics add-on and reflect its last sync. Missing metrics remain unavailable.":
    "Insights and follower history require the Zernio Analytics add-on and reflect its last sync. Missing metrics remain unavailable.",
};

/** `messages` is the one catalog for `locale`; English needs none. */
export function createTranslator(locale: Locale, messages?: Messages) {
  function t<K extends MessageKey>(key: K, ...args: MessageArgs<K>): string {
    const message = messages?.[key] ?? key;
    const values = args[0] as Record<string, string | number> | undefined;
    return message.replace(/\{(\w+)\}/g, (placeholder, name: string) =>
      values?.[name] === undefined ? placeholder : String(values[name]),
    );
  }

  return {
    locale,
    t,
    label: (value: string) =>
      Object.hasOwn(labels, value) ? t(labels[value]) : value,
  };
}

export type I18n = ReturnType<typeof createTranslator>;
