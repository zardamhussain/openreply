import { z } from "zod";
import { normalizeUtmValue } from "@/lib/tracking/utm";

export const DEFAULT_THANK_YOU = "Btw just wanted to say thanks for following me, I appreciate the support 🙌";

export const optionalUtmField = z
  .string()
  .max(200)
  .optional()
  .nullable()
  .transform((value) =>
    value === undefined ? undefined : normalizeUtmValue(value)
  );

const fields = z.object({
  name: z.string().min(1).max(100),
  goal: z.string().min(1).max(120).optional().nullable(),
  socialAccountId: z.string().min(1).optional().nullable(),
  postId: z.string().min(1).optional().nullable(),
  postUrl: z.string().url().optional().nullable(),
  pendingNextReel: z.boolean().optional().default(false),
  matchAnyPost: z.boolean().optional().default(false),
  keywords: z.array(z.string().min(1).max(50)).max(10).optional().default([]),
  matchAnyWord: z.boolean().optional().default(false),
  dmTriggerEnabled: z.boolean().optional().default(false),
  dmMessage: z.string().min(1).max(1000),
  openingDmEnabled: z.boolean().optional().default(false),
  openingDmMessage: z.string().max(1000).optional().nullable(),
  openingDmButtonLabel: z.string().max(64).optional().nullable(),
  linkButtonLabel: z.string().max(20).optional().nullable(),
  requireFollow: z.boolean().optional().default(false),
  followPromptMessage: z.string().max(1000).optional().nullable(),
  followPromptButtonLabel: z.string().max(20).optional().nullable(),
  followUpEnabled: z.boolean().optional().default(false),
  followUpMessage: z.string().max(1000).optional().nullable(),
  // Minutes to wait before the follow-up. Capped below 24h so it stays inside
  // Instagram's messaging window.
  followUpDelayMinutes: z.number().int().min(0).max(1439).optional().default(0),
  publicReplyEnabled: z.boolean().optional().default(false),
  publicReplyMessage: z.string().max(1000).optional().nullable(),
  publicReplyMessages: z
    .array(z.string().max(1000))
    .max(10)
    .optional()
    .default([]),
  // Empty string means "no tracked link"; a URL sets one.
  trackedDestinationUrl: z
    .union([z.string().url(), z.literal("")])
    .optional()
    .nullable(),
  // Optional second tracked link, rendered as a second DM button.
  secondaryDestinationUrl: z
    .union([z.string().url(), z.literal("")])
    .optional()
    .nullable(),
  secondaryButtonLabel: z.string().max(20).optional().nullable(),
  utmCampaign: optionalUtmField,
  utmContent: optionalUtmField,
  isActive: z.boolean().optional().default(true),
  wholeWordMatch: z.boolean().optional().default(true),
});

type TriggerSettings = {
  followUpEnabled: boolean;
  followUpMessage?: string | null;
  matchAnyWord: boolean;
  keywords: string[];
  openingDmEnabled: boolean;
  openingDmMessage?: string | null;
  openingDmButtonLabel?: string | null;
};

function checkTrigger(d: TriggerSettings, ctx: z.RefinementCtx) {
  if (d.followUpEnabled && !d.followUpMessage?.trim()) {
    ctx.addIssue({ code: "custom", message: "Add a follow-up message.", path: ["followUpMessage"] });
  }
  if (!d.matchAnyWord && !d.keywords.length) {
    ctx.addIssue({ code: "custom", message: "Add at least one keyword, or match any word", path: ["keywords"] });
  }
  if (d.openingDmEnabled && (!d.openingDmMessage?.trim() || !d.openingDmButtonLabel?.trim())) {
    ctx.addIssue({ code: "custom", message: "Opening DM needs a message and a button label", path: ["openingDmMessage"] });
  }
}

export const createAutomationSchema = fields.superRefine(checkTrigger).refine(
  d => d.matchAnyPost || d.pendingNextReel || Boolean(d.postId),
  { message: "Choose which post(s) trigger the campaign", path: ["postId"] },
);

const pendingFields = fields.omit({
  postId: true, postUrl: true, socialAccountId: true, isActive: true,
  pendingNextReel: true, matchAnyPost: true,
}).extend({
  version: z.literal(1),
  name: z.string().trim().min(1).max(100),
  keywords: z.array(z.string().trim().min(1).max(50)).max(10).default([]),
  dmMessage: z.string().trim().min(1).max(1000),
});

const pendingSchema = pendingFields.strict().superRefine(checkTrigger).superRefine((d, ctx) => {
  for (const key of ["trackedDestinationUrl", "secondaryDestinationUrl"] as const) {
    if (d[key] && !/^https?:\/\//i.test(d[key])) {
      ctx.addIssue({ code: "custom", path: [key], message: "Use an HTTP or HTTPS link." });
    }
  }
  if (d.publicReplyEnabled && !d.publicReplyMessages.some(text => text.trim()) && !d.publicReplyMessage?.trim()) {
    ctx.addIssue({ code: "custom", path: ["publicReplyMessages"], message: "Add a public reply." });
  }
});

export type PendingCampaignInput = z.input<typeof pendingSchema>;
export type CampaignPlatform = "INSTAGRAM" | "THREADS";

export function validatePendingCampaign(platform: CampaignPlatform, input: unknown) {
  return pendingSchema.refine(d => platform !== "THREADS" || !(
    d.dmTriggerEnabled || d.openingDmEnabled || d.requireFollow || d.followUpEnabled ||
    d.publicReplyEnabled || d.secondaryDestinationUrl || d.linkButtonLabel
  ), { message: "Threads campaigns support a public reply and one tracked link." }).parse(input);
}

// Fields from the campaign list are copied by allowlist. Links get fresh tracking IDs on activation.
export function copyCampaignConfig(source: Record<string, unknown>): PendingCampaignInput {
  const links = source.trackedLinks as {destinationUrl: string; label: string}[] | undefined;
  return pendingFields.parse({
    ...source, version: 1,
    publicReplyMessages: Array.isArray(source.publicReplyMessages) && source.publicReplyMessages.length
      ? source.publicReplyMessages : source.publicReplyMessage ? [source.publicReplyMessage] : [],
    trackedDestinationUrl: links?.[0]?.destinationUrl,
    secondaryDestinationUrl: links?.[1]?.destinationUrl, secondaryButtonLabel: links?.[1]?.label,
  });
}
