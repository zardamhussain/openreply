# Public Media Reel statistics

Use one OpenReply workspace per deployment. All Instagram accounts connected in that workspace are eligible. Use a dedicated workspace if some accounts must stay private. Keep the workspace and destination fixed while links exist. Unlink before switching either.

## Setup

1. Review pending migrations and apply the OpenReply Prisma migrations through the usual deployment process (`prisma migrate deploy`). Include `20270101000000_reels` and regenerate the Prisma client (`prisma generate`) for both web and worker builds. Gyarari uses a new Firestore collection `publicMediaReels` keyed by public media ID. Keep it server-only. No Firestore backfill or composite index is needed.
2. Set the same random server-only `REEL_API_SECRET` of at least 32 bytes on OpenReply web and Gyarari. Set `REEL_WORKSPACE_ID` on OpenReply web and its DM worker. Set `OPENREPLY_REEL_URL=https://<openreply-host>/api/internal/reels` on Gyarari. Use a direct HTTPS endpoint and restrict ingress to Gyarari where possible.
3. Run the existing DM worker for recurring polling. Connect the owning professional account. For Meta Instagram Login the existing OAuth flow requests `instagram_business_basic` and `instagram_business_manage_insights`. Check app access and reconnect older grants. For Zernio ensure post analytics are enabled and synced. See [Meta's Media Insights example](https://www.postman.com/meta/instagram/request/hsmnw86/media-insights). Available metrics vary. Per-Reel repost support could not be independently confirmed. A rejected Meta metric set is retried without reposts on code 100.
4. In Public Media select one episode or video, open **Instagram Reel** with admin write access, and paste the canonical HTTPS /reel/ link. Only owned Reels returned by the account adapter can be matched (up to 500 recent items for Meta, the available account posts response for Zernio). Share redirects are never followed. Check **Refresh** and **Unlink** there.

## Cached reads and polling

The authenticated internal POST accepts action (link, read, refresh, unlink), media ID in media, UUID in binding and canonical url. Link and refresh return absolute snapshots. Multiple bindings share a tracker by shortcode. A new tracker fetches immediately. Existing trackers return their snapshot. Active Reels poll at 5, 30, 180 or 720 minutes by age, tripled when unchanged and capped at one day. Failures back off. Each worker sweep processes up to 15 due trackers. The last unlink stops polling.

While open, the admin dialog asks Gyarari for a snapshot every minute. Gyarari calls OpenReply with a bearer token and the stored binding, media ID and canonical URL. A read only looks up the bound tracker in OpenReply. Only initial linking, manual refresh and worker polling contact Instagram providers. Gallery requests contact neither OpenReply nor Instagram. Gyarari validates identity and revisions before caching updated counts in Firestore. If OpenReply is unavailable the dialog shows the last local snapshot and an error. Null indicates an unavailable count.
