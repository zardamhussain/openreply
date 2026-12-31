# Post scheduling and campaign activation

Open **Posts → Create post** as a workspace owner or administrator. Choose destinations, add public HTTPS media URLs in carousel order, write a shared caption, and customize individual destinations as needed. Enable **Comment automation** on each destination that should launch a campaign. A Threads campaign uses a public reply. An Instagram campaign can use the existing DM, tracked buttons, follow gate, follow-up and public reply settings. The copy picker brings over configuration and creates fresh tracking links when the campaign activates.

Choose **Save draft**, **Publish now** or **Schedule post**. The composer defaults to the browser timezone because the workspace model has no timezone setting. It stores a UTC instant and the selected IANA name. Repeated local times require the user to select an occurrence. The calendar uses UTC for a consistent shared view.

## Deployment

1. Back up PostgreSQL using your usual procedure. Install the locked dependencies and run `npm run db:generate`. Run `npm run db:migrate` once against the target database before rolling out the new worker and web processes. The migration adds scheduler tables, enums, indexes and an optional Instagram permission field. Existing campaigns need no backfill.
2. Host each media file at a public HTTPS URL that the publishing provider can fetch without signing in. Keep the file available through publication and for as long as drafts or duplicates may reuse it. For posts created with the earlier storage-key format, replace each legacy media reference with a public URL before publishing.
3. Set the same public HTTPS `NEXTAUTH_URL`, `NEXTAUTH_SECRET`, `ENCRYPTION_KEY`, database and Redis configuration on web and worker.
4. Deploy the web app with `npm run build` and `npm start`, or the existing Docker web target. Restart the existing always-on `npm run worker` process or Docker worker target. The worker now also consumes the `post-scheduler` queue. Inspect the scheduler result from `GET /api/health`, including the reconciliation heartbeat and consumer count.
5. For direct Instagram, enable **instagram_business_content_publish** on the app and obtain the required access for the accounts you serve. Use **Verify publishing permission · Reconnect** in the composer, signing in to the intended Instagram professional account. The ordinary campaign-only connection remains available. Direct Threads already requests **threads_basic**, **threads_content_publish**, **threads_read_replies** and **threads_manage_replies**. Reconnect in Settings if the token expired or the grant was revoked.
6. For accounts using Zernio, refresh the connection's webhook registration through Settings to subscribe to publishing events. The worker also reads publication status from the existing workspace connection. No Zernio configuration is needed for direct accounts.

OpenReply stores the supplied URL and passes it directly to the publishing provider. The composer detects JPEG, PNG and MP4 from the filename. For other links it checks the host’s Content-Type and prompts for a format only if detection is inconclusive. API callers can omit mimeType for recognized filenames. The file must meet the selected provider’s format and size requirements.

### AI-generated content

Turn on **AI-generated content** in the composer, or send `aiGenerated: true` next to `caption` in the API and the MCP `create_post` and `update_post` tools. It is off by default, belongs to the whole post, and is kept by drafts, edits, duplicates and retries. Leaving it out of an update keeps the saved choice; `false` clears it. OpenReply never adds text to the caption for it.

| Destination | Direct connection | Zernio | Covers |
| --- | --- | --- | --- |
| Instagram | `is_ai_generated` | `isAiGenerated` | Images, Reels, carousels (one label for the whole carousel) |
| Threads | `is_made_with_ai` | `isAiGenerated` | Text, images, videos, carousels |
| YouTube | No direct connection | `containsSyntheticMedia` | Videos. YouTube decides how the disclosure appears |

Choose it before publishing: OpenReply does not change it afterwards. Instagram has no way to change it through its API; a YouTube video can be changed in YouTube Studio. A platform may also label a post by itself, even with the switch off. `supportsAiLabel` in `lib/scheduler/media.ts` lists what is supported, and the composer and details page name any selected destination that is not. Sources: [Instagram](https://developers.facebook.com/documentation/instagram-platform/content-publishing), [Threads](https://developers.facebook.com/documentation/threads/posts), [YouTube](https://developers.google.com/youtube/v3/docs/videos), [Zernio](https://zernio.com/openapi.yaml).

### YouTube

A YouTube destination publishes exactly one MP4 video per post. YouTube takes the title and the description separately, so the composer adds a title, a visibility (public, unlisted or private) and a category for each YouTube channel, plus two disclosures: **Made for kids** and **Altered or synthetic content**. OpenReply always sends `madeForKids` (false unless chosen) because YouTube may block views when it is never set, and sends `containsSyntheticMedia` only when chosen. The **AI-generated content** switch sends the same disclosure; the YouTube checkbox covers realistic altered content on that channel only. An empty title uses the first line of the description. YouTube detects a Short from a vertical video of three minutes or less; there is no flag to set. The video thumbnail URL becomes the custom cover.

YouTube has no DM inbox, so a YouTube destination cannot start a comment campaign and the composer hides that section. Connect a YouTube channel through Zernio in Settings, then select it. A public scheduled video is uploaded early as private and released by YouTube at the scheduled time. Custom thumbnails need a phone-verified channel; the video still publishes without one.

```js
targets: [{
  socialAccountId: youtubeAccountId,
  videoTitle: "Build a REST API from scratch",
  videoVisibility: "public",
  videoCategoryId: "27",
  videoMadeForKids: false,
  videoSyntheticMedia: true,
  caption: "Full description text.",
}]
```

For each MP4 in a new or edited post, enter a public HTTPS thumbnail image URL. API clients send it as `media[].thumbnailUrl`. The scheduler uses the image as the video poster and submits it as the cover for single-video Instagram Reels. For Threads and carousel items it is a scheduler preview. Previously scheduled videos can still publish with their original provider defaults. [Meta Reel container parameters](https://developers.facebook.com/documentation/instagram-platform/instagram-graph-api/reference/ig-user/media) · [Zernio Reel covers](https://docs.zernio.com/platforms/instagram)

## Execution and recovery

PostgreSQL holds the logical post, its ordered media and the independent status and versioned campaign configuration of every target. A worker sweep runs at startup and every 15 seconds. It registers delayed direct-provider jobs within a rolling hour and submits future Zernio schedules immediately. Redis can be rebuilt from these records. Jobs lock the parent and target, check the revision, and claim a lease before proceeding. Multiple workers may consume the same queue.

Direct Meta jobs create media containers, retain carousel child IDs, wait for readiness and publish the parent. Zernio gets one remote post per target with a deterministic operation ID. Its internal post ID is persisted separately from the native social ID. Signed lifecycle notifications wake up an account-scoped status check. Remote schedules must be withdrawn before replacement. Withdrawal converts the original Zernio post to a draft, retaining its remote record.

A switch of an Instagram account between Zernio and Meta marks its posts (`switchStartedAt`) before it asks Zernio to change them. While a post is marked, the worker reads it at Zernio first (`lib/posts/moved-post.ts`): a draft is scheduled there again as the same post, and anything else is left as it is. If Zernio refuses, the post is read once more, and only a post that is certainly still a draft or gone is created anew. While an earlier request without an answer could still land (6 minutes), nothing is created, given up, edited or cancelled. A post moved to Meta keeps the ID of its Zernio draft (`zernioDraftId`) for the way back. A post that a switch hands to Zernio is not given up while Zernio is unreachable, but it is not sent late without asking either: once it is certain that it is not out and it is more than 30 minutes past its time, it fails with `HELD_UP` and waits for **Retry publishing**, a new time or a cancellation. That follows the rule for other posts, which fail after 8 attempts (about 25 minutes) and then wait for **Retry publishing**.

After the provider confirms the account, native ID and permalink, a separate activation job uses the manual campaign creation service and atomically records the resulting campaign. It appears in **Campaigns**. Recovery replays retained early comment events only for the verified account/post and immediately reconciles Instagram comments. Threads replay depends on retained reply notifications. Campaign management and delivery continue through the existing engine.

A failed campaign can be retried from the post details while publication stays successful. A definitive publishing failure can be retried separately after fixing the account or media issue. Zernio's refusal of content it already has for that account (`duplicate_content`) is such a failure; its other 409 answers are retried. A disconnected historical target retains its post record. Uncertain submissions enter **Publication unknown**. **Check provider status** is read-only. When a direct Meta publish response is lost before its native ID can be recorded, an operator may need to inspect the account. OpenReply does not infer ownership from a similar caption or repeat an ambiguous publish request.

## Authenticated API

These session-authenticated dashboard endpoints use the active workspace. Members can read posts. Owners and administrators can write. Use same-origin JSON requests for mutations. Existing integration keys have campaign-read permissions only.

| Method and path | Operation |
| --- | --- |
| GET /api/posts | Paginated posts. Optional platform, account, status, campaign, from, to and page. Dates are ISO UTC, with an exclusive upper bound. |
| GET /api/posts/{id} | Post, ordered media and per-account state. |
| POST /api/posts | Create using intent draft, publish or schedule. Supply a stable UUID idempotencyKey for retries of the same submission. |
| PUT /api/posts/{id} | Replace an editable post using its current revision and the same payload shape. Use schedule to reschedule. |
| POST /api/posts/{id} | Run duplicate, cancel, retry-publication, retry-campaign or reconcile. Include revision, targetId for target actions, and a fresh idempotencyKey for each intended duplicate. |

Example from an authenticated dashboard session. Replace the account ID with a Threads account from the current workspace.

```js
const request = {
  intent: "schedule",
  idempotencyKey: crypto.randomUUID(),
  caption: "Comment GUIDE for the guide.",
  aiGenerated: false,
  timezone: "Asia/Kolkata",
  scheduledAt: new Date(Date.now() + 3600000).toISOString(),
  media: [],
  targets: [{
    socialAccountId: accountId,
    campaignConfig: {
      version: 1,
      name: "Guide launch",
      keywords: ["GUIDE"],
      dmMessage: "Here is the guide: https://example.com/guide"
    }
  }]
};
const response = await fetch("/api/posts", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(request)
});
const result = await response.json();
if (!response.ok) throw new Error(result.error);
const { id, revision } = result.data;
```

For an Instagram image, set `media` to `[{"url":"https://media.example.com/launch.jpg","mimeType":"image/jpeg"}]` and select the Instagram account ID. The order of entries sets the carousel order. For multiple destinations, add one target per connected account. Each can supply its own caption and campaignConfig. A null campaignConfig disables automation. For a failed activation, send `{"action":"retry-campaign","revision":1,"targetId":"TARGET_ID"}` to the post action endpoint.

## Staging smoke test

Use authorized staging accounts, a staging Meta app, a staging Zernio connection where applicable, public HTTPS image and video fixtures and isolated database/Redis services.

- Check the health endpoint. Add an image URL and an MP4 URL. Verify that each file opens without signing in and that a saved draft retains the URLs in order.
- Schedule an Instagram image, Reel and carousel, and a Threads text and media post. Add both platforms to one logical post. Close the browser. Check each native permalink, publication timestamp and campaign ID in the details page. Confirm the carousel campaign points to the parent media ID.
- Submit a keyword comment immediately after publication from a separate test account. Check delivery logs and actual receipt on Instagram and Threads. Redeliver the same signed event and confirm one reply.
- Schedule a future post, restart the worker, and confirm eventual publication once. Reschedule another before the original due time and cancel a third. Verify the superseded schedules produce no content. Repeat for Zernio and confirm the replaced remote schedule is a draft.
- Revoke a staging permission on one destination. Verify the other destination and its campaign proceed. Reconnect and retry only the affected target. Verify a campaign-only retry leaves the native post count unchanged.
- Inspect existing manually created campaigns, test a second workspace, and confirm a member can read the calendar but cannot change a post.

## Implementation map

| Area | Files |
| --- | --- |
| Persistence | prisma/schema.prisma and prisma/migrations/20261203000000_post_scheduler/migration.sql |
| API and validation | app/api/posts/route.ts, app/api/posts/[id]/route.ts, lib/posts/http.ts, query.ts, mutate.ts, editable.ts, time.ts |
| Providers and media | lib/scheduler/provider.ts, media.ts, lib/meta/oauth.ts, app/api/instagram/connect/route.ts and callback/route.ts |
| Scheduling and monitoring | worker/dm-worker.ts, lib/posts/jobs.ts, worker.ts, status.ts, webhook.ts, app/api/health/route.ts, lib/zernio/manage-remote.ts and webhook-handler.ts |
| Campaigns and comments | lib/posts/activate.ts, lib/campaigns/config.ts and create.ts, app/api/automations/route.ts, lib/polling/comment-reconciler.ts, lib/queue/client.ts, dm-worker.ts and threads-worker.ts |
| Dashboard | components/sidebar.tsx, app/(dashboard)/posts/page.tsx, new/page.tsx, [id]/page.tsx, components/posts/ |
| Tests | Scheduler media, provider, campaign, worker, date conversion and database lifecycle suites in __tests__ alongside updated delivery, webhook registration and legacy migration fixtures |

<details>
<summary>Full changed-file inventory</summary>

Modified files

```text
README.md
__tests__/comment-delivery.test.ts
__tests__/threads-worker.test.ts
__tests__/tracked-link-order.db.test.ts
__tests__/zernio-management.test.ts
__tests__/zernio-threads.test.ts
app/api/automations/route.ts
app/api/health/route.ts
app/api/instagram/callback/route.ts
app/api/instagram/connect/route.ts
components/sidebar.tsx
lib/meta/oauth.ts
lib/polling/comment-reconciler.ts
lib/queue/client.ts
lib/queue/dm-worker.ts
lib/queue/threads-worker.ts
lib/zernio/client.ts
lib/zernio/manage-remote.ts
lib/zernio/webhook-handler.ts
package.json
prisma/schema.prisma
worker/dm-worker.ts
```

New files

```text
__tests__/post-lifecycle-webhook.test.ts
__tests__/post-time.test.ts
__tests__/post-worker.test.ts
__tests__/posts-http.test.ts
__tests__/posts.db.test.ts
__tests__/scheduled-campaign.test.ts
__tests__/scheduler-media.test.ts
__tests__/scheduler-provider.test.ts
app/(dashboard)/posts/[id]/page.tsx
app/(dashboard)/posts/new/page.tsx
app/(dashboard)/posts/page.tsx
app/api/posts/[id]/route.ts
app/api/posts/route.ts
components/posts/account-avatar.tsx
components/posts/comment-automation.tsx
components/posts/composer.tsx
components/posts/post-action.tsx
components/posts/post-elements.tsx
docs/post-scheduler.md
lib/campaigns/config.ts
lib/campaigns/create.ts
lib/posts/activate.ts
lib/posts/editable.ts
lib/posts/http.ts
lib/posts/jobs.ts
lib/posts/mutate.ts
lib/posts/query.ts
lib/posts/retry-after.ts
lib/posts/status.ts
lib/posts/time.ts
lib/posts/webhook.ts
lib/posts/worker.ts
lib/scheduler/media.ts
lib/scheduler/provider.ts
prisma/migrations/20261203000000_post_scheduler/migration.sql
```

</details>

## Provider references

The installed Next.js and Prisma versions and this repository's account and campaign models govern the implementation. Provider contracts and operational background are documented in the [Instagram publishing guide](https://developers.facebook.com/documentation/instagram-platform/content-publishing), [Threads publishing guide](https://developers.facebook.com/documentation/threads/posts), [Zernio posts reference](https://docs.zernio.com/posts/create-post), [Zernio webhook reference](https://docs.zernio.com/webhooks) and [BullMQ delayed jobs guide](https://docs.bullmq.io/guide/jobs/delayed).
