# Setup

Get OpenReply running end to end: choose your Instagram connection, deploy the web app and worker, configure the databases, and test a campaign. OpenReply is self-hosted with either provider.

If you use a coding assistant, start with [Set it up with an AI assistant](#set-it-up-with-an-ai-assistant). Its first decision is your provider, before any Meta app secrets.

## Choose your Instagram connection first

| Connection | What you configure | Costs |
| --- | --- | --- |
| **[Zernio](zernio.md), recommended for simpler connection setup** | A Zernio API key in Settings, a profile, and an Instagram account. OpenReply registers the webhook. No own Meta app or Meta secrets required. | Optional paid provider, plus your hosting. |
| **[Your own Meta app](#the-meta-app)** | Your Meta app, its login configuration, app secret, webhook, and App Review where required. | Your hosting and any other services you use. No Zernio subscription. |

Both use the official Instagram API and remain subject to Instagram’s policies, account requirements, permissions, rate limits, and messaging windows. Both need PostgreSQL, Redis, email delivery, and a running worker. An account can be [moved from Zernio to your own Meta app](#moving-an-account-from-zernio-to-your-meta-app), and back, without losing anything.

Learn about the optional provider at [Zernio](https://zernio.com/?utm_source=openreply&utm_medium=sponsorship&utm_campaign=openreply-integration&utm_content=setup-provider). Check the [provider guide and feature limits](zernio.md) before choosing.

## How it is built

OpenReply is two processes and two datastores.

- Web app and API: Next.js. Serves the dashboard, the OAuth callback, and the incoming webhook. Runs well on Vercel.
- Worker: a long-running Node process (`npm run worker`) that consumes the send queue and runs the polling reconciler. It cannot run on Vercel, because serverless functions are short-lived and a queue consumer has to stay up. Railway, Render, Fly, or any always-on box works.
- PostgreSQL: campaigns, logs, accounts, sessions.
- Redis: the BullMQ send queue and the per-account rate limiter.

The web app and the worker must share the same `DATABASE_URL`, the same `REDIS_URL`, and the same `ENCRYPTION_KEY`. The web app writes an encrypted Instagram token; the worker decrypts it to send. Different keys mean every send fails to decrypt.

## What you need first

- **Direct Meta only:** a Facebook account for Meta developer registration. Zernio users skip the own-app setup.
- An Instagram Business or Creator account. A personal account cannot be connected. Switch it in the Instagram app under Settings, Account type, if needed.
- A [Resend](https://resend.com) or [Postmark](https://postmarkapp.com) account for login emails, with a verified sender domain. Resend is the default; set `EMAIL_PROVIDER=postmark` to use Postmark. Login is email magic links only, so without a configured email provider nobody can sign in. If you already run your own mail server, you can point `EMAIL_SERVER` at it instead — see the [environment variables](#environment-variables) table.
- Somewhere to host. The recommended setup, used throughout this guide, is Vercel for the web app and Railway for the worker plus Postgres and Redis. Check hosting costs for your usage; the always-on worker needs a suitable service plan.

## Hosting and your domain

You do not need to buy a domain. Deploying the web app to Vercel gives you a free public URL like `your-app.vercel.app`, and that URL is what everything else points at: `NEXTAUTH_URL`, provider callbacks and incoming webhooks use it. If you want a custom domain later you can add one, but it is optional and you can launch without it.

Recommended split:

- Web app: Vercel. You get `your-app.vercel.app` for free on deploy.
- Worker, Postgres, Redis: Railway.

Do Railway first, because Vercel needs the database URLs from it.

### Step 1: Railway (Postgres, Redis, worker)

1. Create a Railway account and a New Project.
2. In the project, click New, then Database, then Add PostgreSQL.
3. Click New, then Database, then Add Redis.
4. Add the worker: click New, then GitHub Repo, and select your fork of this repo. Railway detects the Node app.
5. Open the worker service's Settings and set the Build Command and Start Command:
   ```
   Build Command:  npm run db:generate
   Start Command:  npm run worker
   ```
   The worker only needs the generated Prisma client, not `next build`. Do not leave the build as the default `npm run build`: it runs `next build` needlessly, and any build step that reaches the database (like `prisma migrate deploy`) fails here, because the worker cannot connect to Postgres at build time. Migrations are applied by the web app's `vercel-build` (Step 3) and by the manual `db:migrate` below, never by the worker.
6. Open the worker service's Variables and add the shared environment variables and any variables required by your chosen provider from the [table below](#environment-variables). For the worker, use Railway's internal database and Redis hostnames (they look like `postgres.railway.internal` and `redis.railway.internal`); inside Railway's network they are faster and free of egress. `NEXTAUTH_URL` is your Vercel domain. `ENCRYPTION_KEY` must be the exact same value you will use on Vercel.

Getting the connection URLs. Open the Postgres service, then its Variables or Connect tab. You will see two URLs:

| Variable | Host | Use it for |
| --- | --- | --- |
| `DATABASE_URL` | `postgres.railway.internal` | the Railway worker only |
| `DATABASE_PUBLIC_URL` | `*.proxy.rlwy.net` | Vercel, and running migrations from your machine |

Redis is the same: `REDIS_URL` (internal) for the worker, `REDIS_PUBLIC_URL` (public proxy) for Vercel.

Vercel runs outside Railway's private network, so if you give Vercel an internal `*.railway.internal` URL it will hang and time out. Always give Vercel the public URLs.

### Step 2: Migrate the production database

Run once from your machine, using the public Postgres URL:

```bash
DATABASE_URL="postgresql://...proxy.rlwy.net.../railway" npm run db:migrate
```

### Step 3: Vercel (web app, and your domain)

1. Create a Vercel account and Add New Project, importing your fork. It auto-detects Next.js.
2. Under the project's Settings, then Environment Variables, add the shared environment variables and your provider’s variables from the [table below](#environment-variables). Use these values:
   - `NEXTAUTH_URL`: your Vercel domain, for example `https://your-app.vercel.app`. This is the free domain Vercel assigns on deploy.
   - `DATABASE_URL` and `REDIS_URL`: the public Railway URLs (`DATABASE_PUBLIC_URL` and `REDIS_PUBLIC_URL` from Railway).
   - `ENCRYPTION_KEY`: the exact same value as on the worker.
3. Deploy. The build runs `prisma generate` before `next build`, so the Prisma client is generated even though it is gitignored.
4. The daily token-refresh cron is wired up in `vercel.json`.

Note on crons: Vercel's free plan allows each cron to run at most once per day. The repo's crons are set to daily for that reason. The comment polling reconciler does not use a Vercel cron; it runs inside the Railway worker on its own interval, so the free plan is not a constraint there.

Optional custom domain: if you want `openreply.yoursite.com` instead of the Vercel URL, add it in Vercel under Domains and make it primary. Then update `NEXTAUTH_URL` and the two Meta URLs (Step 7 and Step 8 below) to the new domain, and update the worker's `NEXTAUTH_URL` too, or tracked links in DMs will point at the old domain.

## Environment variables

Copy `.env.example` to `.env` for local work, or set these in Vercel and Railway for hosting. Zernio credentials are saved in Settings, not environment variables. The Meta variables in the second table are only for direct Meta connections.

| Variable | What it is |
| --- | --- |
| `NEXTAUTH_URL` | Your public URL. Your Vercel domain in production, your tunnel URL locally. |
| `NEXTAUTH_SECRET` | Random secret. `openssl rand -base64 32` |
| `CRON_SECRET` | Random secret protecting the token-refresh cron. |
| `ENCRYPTION_KEY` | 32-byte hex. `openssl rand -hex 32`. Encrypts provider credentials and Instagram tokens. Identical across web and worker. |
| `DATABASE_URL` | PostgreSQL connection string. Public Railway URL on Vercel; internal on the worker. |
| `REDIS_URL` | Redis connection string. Must support blocking commands, so an HTTP-only Redis will not work with BullMQ. |
| `EMAIL_PROVIDER` | Optional. `resend` (default) or `postmark`. `EMAIL_SERVER`, if set, takes precedence. |
| `RESEND_API_KEY` | Resend API key. Required when `EMAIL_PROVIDER` is unset or `resend`. |
| `AUTH_POSTMARK_KEY` | Postmark server API token. Required when `EMAIL_PROVIDER=postmark`. |
| `EMAIL_FROM` | Sender address on a domain verified with the selected email provider. The placeholder will not deliver. |
| `ALLOWED_EMAILS` | Optional. Comma-separated allowlist of addresses that may sign in, case insensitive. Unset, anyone who reaches your public URL can request a magic link and gets their own workspace, which is worth closing on an instance you run for yourself. |
| `EMAIL_SERVER` | Optional. An SMTP URL, for example `smtps://login%40example.com:password@mail.example.com:465`. If set, it sends magic links instead of the selected API provider and neither API key is needed. URL-encode special characters in the user and password (`@` becomes `%40`). Port 465 with `smtps://` is implicit TLS, port 587 with `smtp://` is STARTTLS. |

**Direct Meta only.** Leave these unset if all accounts use Zernio:

| Variable | What it is |
| --- | --- |
| `META_APP_ID` | The Meta app's own ID, see Step 5. |
| `FACEBOOK_APP_SECRET` | The Meta app's own secret. It also proves that webhooks come from Meta. |
| `META_LOGIN_CONFIG_ID` | The number of the login configuration, see Step 5. |
| `WEBHOOK_VERIFY_TOKEN` | Any random string. You paste the same value into Meta's webhook config. |
| `META_UNIFIED_GRAPH_API_VERSION` | Optional. Graph API version for these accounts. Default `v27.0`. |
| `INSTAGRAM_APP_ID`, `INSTAGRAM_APP_SECRET`, `META_GRAPH_API_VERSION` | Only for an older app that uses the [original Instagram login](#older-apps-the-original-instagram-login). |

**Threads only.** Leave these unset if you do not connect Threads accounts:

| Variable | What it is |
| --- | --- |
| `THREADS_APP_ID` | The Threads App ID from App settings > Basic in the Meta app. |
| `THREADS_APP_SECRET` | The separate Threads App Secret from Use cases > Customize > Settings in the Threads API use case. Webhook notifications are signed with this secret, not the Meta app secret. |
| `THREADS_VERIFY_TOKEN` | Any random string. You paste the same value into the Threads webhook callback config. |

`ENCRYPTION_KEY` must be exactly 64 hex characters or the app throws on boot.

Optional, for tuning the polling reconciler (defaults are fine to start):

| Variable | Default | What it does |
| --- | --- | --- |
| `COMMENT_POLL_INTERVAL_MS` | `300000` | How often the worker looks for missed comments on active posts: those with a campaign or comments from the lookback period (5 min). With Zernio it is never under 10 minutes, because Zernio caches comments that long. |
| `COMMENT_POLL_QUIET_INTERVAL_MS` | `1800000` | How often it checks every other post (30 min). |
| `COMMENT_POLL_LIMIT_SHARE` | `25` | The percentage of Zernio's requests per minute the sweep may use, from 1 to 50. The sweep and the page refreshes together never use more than half of the limit, so above 25 the sweep takes room from the refreshes. Both also stop while less than half of the limit is left. |
| `COMMENT_POLL_MAX_PER_SWEEP` | `30` | Max new comments acted on per post each time it is checked. Keep it conservative; higher gets closer to Instagram's rate limits. |
| `COMMENT_POLL_LOOKBACK_HOURS` | `72` | How far back a sweep considers comments. |

The worker can also delete old rows from the `OperationalEvent` log. This is off until you turn it on, and deleted rows cannot be recovered.

| Variable | Default | What it does |
| --- | --- | --- |
| `OPERATIONAL_EVENT_CLEANUP_ENABLED` | off | Set to `true` to delete old events. Any other value deletes nothing. |
| `OPERATIONAL_EVENT_RETENTION_DAYS` | `30` | How many days of events to keep. Must be a whole number of at least 1; otherwise nothing is deleted. |

It runs hourly and deletes 1,000 rows at a time, up to 50,000 per run. The history shown on each scheduled post and failed token refreshes are always kept, whatever their age.

## Connect through Zernio

After deployment, sign in as a workspace owner or admin and follow [docs/zernio.md](zernio.md). Save an unrestricted read/write API key with Inbox access, select your existing Zernio profile, then import an Instagram account or connect a new one through Zernio. OpenReply creates its webhook automatically.

You can skip the entire Meta app section below and continue at [Test it end to end](#test-it-end-to-end). None of the direct Meta variables is needed for this path.

**Several Zernio API keys at once.** A workspace can hold more than one Zernio connection. Each one has its own API key, its own profile, its own webhook, and its own set of imported accounts. Use it when different accounts come from different Zernio organisations or profiles — for example one key for your own agency accounts and another for a client's.

Each connection gets its own webhook URL, `/api/zernio/webhook/{workspaceId}/{connectionId}`, and an imported account records the connection it came from, so the right API key answers for it. Add a connection from the Zernio panel with **Add another Zernio connection**; remove one with **Remove Zernio connection** once its accounts are disconnected.

## The Meta app

**Direct Meta connections only.** Zernio users skip this section.

This is the slow part. The code works out of the box; getting Meta to send you comment events is where people lose an afternoon. Every step here exists because skipping it breaks something later. Have your Vercel domain from Step 3 ready, you will paste it in a few times.

New Meta apps connect Instagram through **Unified Login**. You need no Facebook Page. If your app is older and its dashboard shows "API setup with Instagram login", see [Older apps](#older-apps-the-original-instagram-login).

### Step 4: Create the Meta app

Go to [developers.facebook.com/apps](https://developers.facebook.com/apps) and create an app.

- Contact email: one you actually check.
- Use case: **Manage messaging & content on Instagram**. Do not add the Marketing API use case; it has its own review and can block publishing.
- Business: choose or create a business portfolio. Without one, Unified Login does not appear. Meta wants the portfolio that owns the app to be a different one from the portfolio that owns the Instagram account, so you may need two.

### Step 5: Create the login configuration and collect three values

Open Use cases, Manage messaging & content on Instagram, Customize, then **API setup with Unified login**. Create a configuration with exactly these permissions:

| Permission | Used for |
| --- | --- |
| `instagram_basic` | The profile and its posts |
| `instagram_manage_comments` | Reading comments, public replies |
| `instagram_manage_messages` | DMs, buttons, the inbox |
| `instagram_content_publish` | Scheduled posts |
| `instagram_manage_insights` | Statistics. Meta does not turn this one on by itself. |

Let the token never expire if Meta offers the choice. If it has to expire, also add `business_management`: Meta only renews such a token with it. Otherwise connect the account again before the date shown in Settings.

| Environment variable | Where it lives |
| --- | --- |
| `META_APP_ID` | App settings, Basic, App ID |
| `FACEBOOK_APP_SECRET` | App settings, Basic, App secret, click Show |
| `META_LOGIN_CONFIG_ID` | The `config_id=` number inside the login URL of the configuration |

The "Instagram app ID" and "Instagram app secret" belong to the original login. They do not work here.

### Step 6: Give the Instagram account a role, and allow messages

Until the app has Advanced Access, only accounts with a role on it can connect, your own included.

1. In the app dashboard, under Generate access tokens or App roles, invite the exact Instagram username as an Instagram tester.
2. On instagram.com as that account, open Settings, Website permissions, Apps and websites, Tester invites, and accept.
3. In the Instagram app, turn on **Allow access to messages** in the message settings. While it is off, Instagram refuses every DM. OpenReply tells you after connecting if it is off.

The person who connects needs a role on the app and full control of the portfolio that owns the Instagram account. The Instagram tester invite covers the Instagram account, not a person's Facebook account. So for the first login choose the Facebook option and log in as an administrator of the app.

If the login fails, look for **Instagram login checked** in the web server's log or in the `OperationalEvent` table. It lists what Meta granted, never the token:

| It says | Look at |
| --- | --- |
| `permissions` is empty or lacks one | Whether the person has a role on the app, and whether the login configuration lists the permission |
| `missing` is empty and `accountsGranted` is `false` | Whether the person chose the portfolio that owns the Instagram account, has full control of it, and it is not the one that owns the app |
| `tokenType` is not a system user | The configuration has to use a system-user access token |

Before another attempt, remove the app in the Meta business settings of the portfolio that owns the Instagram account, under Integrations, Connected apps, so Meta asks for everything again.

### Step 7: Register the redirect

On the same page, add exactly this as the redirect URL, with your own domain:

```
https://your-app.vercel.app/api/instagram/unified/callback
```

No trailing slash. If it is missing or different, Meta refuses the login. Users connect in OpenReply under Settings with **Connect using your own Meta app**, and one login connects every Instagram account they share there to the workspace they are in. With one workspace per client, share only that client's accounts. An account that is already in another workspace is left alone.

### Step 8: Configure the webhook

Still on that page, find Configure webhooks.

- Callback URL: `https://your-app.vercel.app/api/webhook`
- Verify token: the value of `WEBHOOK_VERIFY_TOKEN` from your environment
- Click Verify and save. It should succeed immediately, because the app answers Meta's verification challenge. If the button is greyed out, click into the verify-token field and paste the token again; editing the callback URL often clears it.
- Subscribe to all four of these fields:

| Field | Without it |
| --- | --- |
| `comments` | Comments are only found by the slower backup check |
| `messages` | "Also reply when someone DMs these words" never fires |
| `messaging_postbacks` | Taps on DM buttons do nothing, so the opening DM and the follow check stop there |
| `messaging_seen` | People who read the opening DM but never tap get no follow-up |

To test delivery without a real comment, click Test next to `comments`, then click Send to My Server. This is a two-step control. Clicking Test only previews the sample payload; the second button is what actually POSTs it to your endpoint. After sending, a row should appear in your `WebhookEvent` table.

If your primary domain ever changes, update this callback URL to the new domain. A non-primary domain will 307-redirect the POST, and Meta does not reliably follow redirects, so webhooks silently stop.

### Step 9: Publish the app

Real comment webhooks are only delivered when the app is in Live state. In Development mode, only the console Test button delivers events. This is the single most common reason for "I set everything up and nothing happens."

Go to the Publish item in the left sidebar. Set the privacy policy, terms of service, and data deletion URLs first, or it will not let you publish. OpenReply ships these pages, on your Vercel domain:

```
https://your-app.vercel.app/privacy
https://your-app.vercel.app/data-deletion
https://your-app.vercel.app/terms
```

Then publish. Depending on your access level, Meta may let you go live for your own tester accounts immediately, or it may require App Review first (see the last section).

### Publishing is not Advanced Access: every account still needs a role on the app

A published app still holds **Standard Access**, which only covers Instagram accounts that have a role on it. Publishing makes the app live; it does not widen who the permissions apply to. Advanced Access, which covers everyone else, comes only from App Review.

So a second account can fail although the first one works, with the same app and the same code. For your own accounts, repeat Step 6 for each one. For accounts you do not control, you need App Review: see [META_APP_REVIEW.md](../META_APP_REVIEW.md).

Meta's pages disagree on whether comment webhooks also work with Standard Access. If they do not arrive although everything else works, OpenReply still finds comments on active posts by checking them about every 5 minutes. DM keywords and button taps have no such backup.

### What Unified Login does not offer

- Meta's Handover Protocol, and switching a personal account to a professional one during the login. Switch it in the Instagram app first.
- Meta does not document the follow check for this login. When Instagram does not say whether someone follows, OpenReply asks a new person to follow first, and trusts the person's tap on the button.

### Older apps: the original Instagram login

An app whose dashboard shows **API setup with Instagram login** can keep using it, and accounts connected that way keep working after you set up Unified Login. OpenReply uses this login when `META_APP_ID` and `META_LOGIN_CONFIG_ID` are not set.

| Environment variable | Where it lives |
| --- | --- |
| `INSTAGRAM_APP_ID` | Instagram, API setup with Instagram login. Not the App ID on the Basic page. |
| `INSTAGRAM_APP_SECRET` | Same page, click Show |
| `FACEBOOK_APP_SECRET` | App settings, Basic, App secret |

- The redirect is `https://your-app.vercel.app/api/instagram/callback`, under Set up Instagram business login.
- Steps 6, 8 and 9 are the same. "Insufficient Developer Role" on the login screen means the tester invite was not accepted.
- If the login works but every call then fails with `Unsupported request - method type: get [code=100, type=IGApiException]`, the account has no role on the app either.
- If both logins are set up, `/api/instagram/connect?login=instagram` still opens this one. Whichever login was used last sends the events: OpenReply removes the other one's webhook, and answers a message once if Meta still reports it twice.

### Moving an account from Zernio to your Meta app

Do not disconnect the account: that deletes its campaigns and history. Do this instead, as a workspace owner or admin:

1. Finish the steps above and restart OpenReply. Connect a spare Instagram account first and check that it answers a comment.
2. In Settings, under Instagram Connection, press **Switch to Meta** on the account. OpenReply lists the posts waiting on Zernio's schedule and asks before it moves them.
3. Log in at Meta and choose the same account.

OpenReply checks that it is the same Instagram account, that all five permissions were granted, that messages are allowed, that every active campaign's post can be found there, and that comments keep their IDs. Then it switches everything in one step. If any check fails, nothing changes and Zernio stays in charge. Campaigns, logs, clicks, follower history and links in DMs you already sent stay.

Zernio usually knows an account by another ID than Meta does, so the IDs in the two dashboards differ. That is normal. OpenReply asks Zernio for Meta's ID of the account (`metadata.instagramScopedId` in Zernio's API) and accepts only the account with exactly that ID. The username never counts, because names can be changed and taken over. If Zernio does not give the ID, OpenReply compares the newest posts on both sides by address and time. It needs at least three that are older than 15 minutes and were published by this account. With fewer it refuses: reconnect the account in Zernio, then try again. An account without posts is fine as long as Zernio gives the ID.

If Meta gives a campaign's post another ID, OpenReply finds the post by its address and moves the campaign to the new ID. If an active campaign's post cannot be found, the switch is refused and names the campaign. A paused campaign does not stop the switch, but choose its post again before you resume it if its post was not found.

Posts are never published twice: a post waiting at Zernio is taken off its schedule before OpenReply publishes it, and a switch is refused while a post is being published or is due within 10 minutes. The taken posts stay in Zernio as drafts; do not publish them there.

Before the first request to Zernio, OpenReply saves which posts it is about to move. If the switch then fails, or the server stops in the middle, the worker reads each of those posts at Zernio and puts back the ones that were taken off. This usually takes 6 to 12 minutes, and longer while Zernio is unreachable. Until then another switch is refused. So keep the worker running, and look at **Posts** after a failed switch.

Two kinds of posts then need you. Both are shown as failed under **Posts**, with the reason, and neither blocks another switch:

- **Held up for more than 30 minutes past its time**, for example because Zernio was down. OpenReply does not send it late by itself. Choose a new time, cancel it, or press **Retry publishing** to send it now. While Zernio is unreachable nobody can tell whether the post is out, so cancelling is refused until Zernio answers.
- **Same text and media as another post.** Zernio accepts the same content for an account only once in 24 hours. Change the text or media, or retry after 24 hours.

Connecting the same account again, through Meta or from Zernio, never makes a second copy, in any workspace: OpenReply stores both IDs, and sends you to **Switch to Meta** or **Switch back to Zernio** instead.

If a switch stops late, Meta may go on sending events for the account. OpenReply ignores them while the account runs through Zernio.

**Switch back to Zernio** on the same account undoes it. Keep the account connected in Zernio for that, and keep Zernio's own automations off. After switching back, Meta still reports button taps, so buttons in DMs already sent keep working. Posts that Zernio still has as drafts are scheduled there again; the others are handed to Zernio as new posts.

A tap that only the previous connection reports is answered about 10 seconds later, because OpenReply first waits for the connection in charge. The same goes for a DM sent in the moment of the switch.

#### Check the first account you switch

Before the switch you can see whether Zernio gives Meta's ID. This only reads, and prints no key:

```sh
curl -s -H "Authorization: Bearer $ZERNIO_API_KEY" "https://zernio.com/api/v1/accounts?platform=instagram" |
  jq -r '.accounts[] | [.username, .platformUserId, .metadata.instagramScopedId, .metadata.loginMethod] | @tsv'
```

The third column has to be the ID that Meta's dashboard shows for the account, starting with 1784.

Every switch, also a refused one, leaves one line in the log that starts with `[Switch]`, and the same facts in the database:

```sql
SELECT "createdAt", message, payload FROM "OperationalEvent"
WHERE message LIKE 'Instagram account %switched to%' ORDER BY "createdAt" DESC LIMIT 5;
```

- `proof`: `account ID`, or `posts` if Zernio did not give the ID.
- `zernioUserId` and `instagramId`: the two IDs of the account.
- `renumberedPosts`: campaign posts that have another ID at Meta. 0 means that post IDs are the same.
- `comments`: `same` if Meta knew a comment that was already answered, `none` if there was none to compare.
- `personIds`: `same`, `different` or `not compared`, see below.

Zernio and Meta should know a person by the same ID, but neither promises it. OpenReply compares the usernames that both inboxes list. While it does not know, it treats the same tap or keyword at the same moment as one event, so nobody gets two answers, and it answers people that only Zernio reported through Zernio. That includes follow-ups that were waiting when you switched, so leave the account connected in Zernio. After the switch, run this on the database:

```sql
SELECT username, provider, "platformUserId", "instagramId", "zernioUserId", "personIdsMatch"
FROM "SocialAccount" WHERE "zernioAccountId" IS NOT NULL;
```

- `true`: nothing to do.
- empty: not known yet. From a second Instagram account, tap a button in a DM that Zernio sent before the switch, wait a minute, and run it again. You should have received one answer. If it is still empty, look at who reported the tap:

  ```sql
  SELECT "createdAt", payload #>> '{entry,0,messaging,0,sender,id}' AS person,
         payload #>> '{entry,0,messaging,0,postback,mid}' AS message
  FROM "WebhookEvent"
  WHERE payload #> '{entry,0,messaging,0,postback}' IS NOT NULL
  ORDER BY "createdAt" DESC LIMIT 5;
  ```

  Two rows with the same person: the IDs match. Two rows with different people for your one tap: they do not. One row: only one side reports such taps, so nothing can be answered twice.
- `false`: the IDs differ. OpenReply goes on answering taps on buttons in Zernio's DMs through Zernio. After switching back the reverse is not possible, because Meta's token is deleted then: a person who taps a button in a DM that Meta sent is answered only if Zernio reports the tap too. Otherwise they have to comment or write the keyword again.

#### Go back to an OpenReply version that does not know both IDs

The version before this one keeps an account that is on Meta running, but it cannot switch it back, and importing the account from Zernio would connect it a second time. So press **Switch back to Zernio** on every account you switched before you deploy that version, or do not import accounts and switch only after you are on the newer version again. The database can stay as it is.

#### Go back to an OpenReply version without Unified Login

The older version cannot use the new login and cannot put posts back. Follow the order:

1. Tell everyone not to start a switch or connect an account until you are done.
2. Press **Switch back to Zernio** on every account you switched.
3. An account that used the original Instagram login before can be kept without Zernio. If that login's settings (`INSTAGRAM_APP_ID` and `INSTAGRAM_APP_SECRET`) are still on the server, open `/api/instagram/connect?login=instagram` and connect it again now, before you deploy the older version. An account that was only ever connected through Unified Login stops working on the older version. Do not disconnect it if you want to keep its history.
4. Wait until this returns 0. The older version would leave these posts as drafts in Zernio:

   ```sql
   SELECT count(*) FROM "ScheduledPostTarget"
   WHERE "switchStartedAt" IS NOT NULL AND status <> 'CANCELLED';
   ```

   If it stays above 0, open the post under **Posts**. Cancel it if you no longer need it.
5. Wait until this returns 0. The older version refuses to start the campaign of a post that was published through Meta once its account is on Zernio:

   ```sql
   SELECT count(*) FROM "ScheduledPostTarget"
   WHERE status = 'PUBLISHED' AND "campaignStatus" IN ('PENDING', 'ACTIVATING', 'RETRY_PENDING');
   ```

   A campaign with the status failed has to be retried on its post now, or created by hand later.
6. If you replaced `FACEBOOK_APP_SECRET` for the new Meta app, put the old value back.
7. Deploy the older version of web, worker and cron together. Leave the database as it is: the new columns are empty or ignored.

A migration needs each table for itself for a moment. Do not run it during a backup or a long query.

## The Threads app

Threads accounts are optional. An Instagram-only deployment needs nothing from this section. Threads uses the same Meta app, but a different use case, a different set of secrets, and a different webhook.

There are two ways to connect a Threads account:

- **Directly, through Meta** — the steps below. You need your own Meta app with the Threads use case.
- **Through Zernio** — see [Connect Threads through Zernio](#connect-threads-through-zernio). You need no Meta app and no Threads secrets at all.

### Connect Threads through Zernio

Zernio holds the platform credentials, so a Zernio-connected Threads account needs **no Meta app, no `THREADS_APP_ID`, no `THREADS_APP_SECRET` and no `THREADS_VERIFY_TOKEN`**. The Threads section above can be skipped entirely.

To connect one:

1. In Zernio, open the profile that holds your account and connect a Threads account to it. A Threads profile belongs to an Instagram Business or Creator account with Threads enabled.
2. In OpenReply, go to Settings and set up the Zernio connection (API key, then profile, then webhook).
3. Under the Zernio panel, click **Connect another Threads account** and authorise. Zernio sends the user to Instagram to approve the Threads profile.
4. Return to Settings and click **Use in OpenReply** next to the Threads account.

How it works after that:

- Zernio delivers each new comment as a `comment.received` webhook. OpenReply queues it and answers it.
- The answer is a **public reply** on the Threads post, carrying the same tracked link an Instagram DM would carry. Threads has no private messages, so there is no DM.
- Zernio's own comment automations should be **off** for these accounts, otherwise the comment gets two answers.
- Zernio's reply endpoint takes an idempotency key. OpenReply sends one per comment, so a retried job replays the original reply instead of publishing a second one.

### Step 1: Add the Threads use case

In the Meta app, add the **Threads API** use case. Then open Use cases > Customize > Settings and add the **Get real-time notifications with Threads Webhooks** sub-use case.

### Step 2: Collect the Threads secrets

Threads has two secrets and they are not interchangeable:

| Where | What |
| --- | --- |
| App settings > Basic | The **Threads App ID**. This is the `client_id` in the OAuth hop. It is not the Facebook App ID. |
| Use cases > Customize > Settings (Threads API use case) | The **Threads App Secret**. Webhook notifications are signed with this secret. The Meta app secret does not verify them. |

Set them as `THREADS_APP_ID` and `THREADS_APP_SECRET`.

### Step 3: Register the OAuth redirect

Under the Threads use case, add the redirect URI:

```
https://your-app.vercel.app/api/threads/callback
```

No trailing slash. The user connects by opening your app, going to Settings, and clicking Connect Threads.

### Step 4: Configure the webhook

Under the Threads webhooks sub-use case, set:

- Callback URL: `https://your-app.vercel.app/api/threads/webhook`
- Verify token: the value of `THREADS_VERIFY_TOKEN` from your environment
- Subscribe to the **moderate** topic, field **replies**

Meta verifies the endpoint with a `hub.challenge` request when you save the callback URL, then sends every notification as a signed POST. The signature is keyed with the Threads App Secret.

### What a Threads campaign does

Threads has no private messaging. A campaign that answers an Instagram comment with a DM answers a Threads reply with a **published reply** on the account's post, carrying the same tracked link. The tracked link, keyword matching, retry handling and delivery log are identical to the Instagram flow; only the delivery differs.

Because the reply is public, the link is visible to everyone on the post. There is no private equivalent.

Two Threads limits shape what a campaign can do:

- The app must own the root post to reply under it, or hold the `threads_keyword_search` or `threads_manage_mentions` permission. OpenReply only answers comments on the connected account's own posts, so the ownership condition holds.
- Threads allows 1,000 API-published replies per profile in a rolling 24-hour period. Read the current usage with `GET /{threads-user-id}/threads_publishing_limit?fields=reply_quota_usage`. OpenReply does not enforce this limit; a busy account can reach it and the replies then fail.

### Migrating from ManyChat or another DM tool: give OpenReply control of conversations

Do this whenever the Instagram account was ever connected to ManyChat or another comment-to-DM tool, even if you have cancelled it. Skip it and comments look fine, but every DM button tap fails.

The symptom: comments work. The public reply posts and the first DM arrives. But when the commenter taps the DM button, nothing comes back, and DM Logs shows the button tap as failed with:

```
The action is invalid since it's not the thread owner. [code=100 sub=2534037 type=IGApiException]
```

Instagram lets any connected app send the one private reply to a comment, which is why the first DM gets through. Every message after that, including the reply to a button tap, has to come from the app that owns the conversation. If another tool is still connected to the Instagram account, it can stay the owner even after you cancel or turn it off.

Fix it in Meta Business Suite, under Settings, Integrations, Conversation routing:

1. Select the Instagram account and open the Partner apps tab. It lists every app connected to the account's messages. Remove any old DM tool from inside that tool, for example ManyChat's Settings, Instagram, Disconnect channel. These apps often do not appear under Instagram's Apps and websites or Facebook's Business integrations, so Partner apps is the place to check.
2. Click Manage next to your OpenReply app and switch on both Access all conversations and Take control of conversations, then save.

Tap the button again on a fresh comment. The follow-up DM should now send.

### The account ID trap (informational)

You do not have to do anything here; OpenReply handles it. It is worth understanding because it is invisible when it goes wrong.

Meta's `/me` returns two IDs. The `id` field is app-scoped. The `user_id` field is the Instagram professional account ID. Webhooks put `user_id` in `entry.id`, and the messaging API keys off `user_id` too. OpenReply stores `user_id`, so a fresh connection matches correctly. If you upgraded from a very old build and an account was stored with the wrong ID, disconnect and reconnect it once.

## Test it end to end

1. Connect the account in Settings. For Zernio, complete the [provider setup](zernio.md). For direct Meta, make sure the account has accepted its tester invite (Step 6) and the app is published (Step 9).
2. Confirm the account appears in OpenReply and `/api/health` reports a healthy worker.
3. Create a campaign on one of your posts with a keyword like `TEST`.
4. From a different Instagram account, comment `TEST` on that post. It must be a different account, because OpenReply ignores your own comments on purpose.
5. Watch for the DM. If nothing arrives, check the DM Logs page and `/api/health`.

Hit `/api/health` any time. It reports the database, Redis, queue, and worker heartbeat. If `worker.healthy` is false, the worker is not running or cannot reach Redis, and no DM will send even though webhooks are being received.

If you want to inspect where a comment stopped, the Postgres tables tell you: `WebhookEvent` for delivery, `DmLog` for send status and errors, `OperationalEvent` for worker crashes and the polling reconciler's sweep logs. A sweep failure that keeps repeating is logged when it starts, then once an hour per account with how often it happened and which campaigns it hit.

## Local development

You need Postgres and Redis. The included `docker-compose.yml` starts both:

```bash
docker-compose up -d
npm run db:generate
npm run db:migrate
```

Or install them natively (macOS):

```bash
brew install postgresql@16 redis
brew services start postgresql@16
brew services start redis
createdb openreply
```

Then set `DATABASE_URL` to match your local user, for example `postgresql://YOUR_USER@localhost:5432/openreply`.

Run the two processes in separate terminals:

```bash
npm run dev
npm run worker
```

For your provider to reach local webhooks, run an HTTPS tunnel and set `NEXTAUTH_URL` to it. For direct Meta, update its webhook and redirect URLs too. Configure the Zernio connection after setting the public URL so registration uses the tunnel:

```bash
ngrok http 3000
```

## Set it up with an AI assistant

Open a clone of this repository in your coding assistant and paste the prompt below. Keep real credentials in your deployment’s secret settings or local `.env`, not committed files.

```text
You are helping me self-host OpenReply in this repository. Read README.md,
docs/setup.md, and docs/zernio.md before changing anything.

My goal: <my own Instagram account, a team workspace, or another use case>.

Work through this order. Ask for decisions or actions only I can supply:

1. Choose the Instagram provider BEFORE asking for Meta secrets or walking me
   through Meta App Review. Recommend Zernio if I want to avoid creating and
   reviewing my own Meta app. Clearly disclose that it is an optional PAID
   service and OpenReply sponsor, that OpenReply remains self-hosted, and that
   direct Meta is still supported. Explain the feature limits in docs/zernio.md.
   Ask which provider I want. Do not silently migrate existing accounts.

2. Choose local or hosted. For hosting, the guide uses Vercel for the web app
   and Railway for the worker, PostgreSQL, and Redis. For local, use Docker
   Compose and a public HTTPS tunnel. Explain infrastructure costs separately.

3. Configure shared services and secrets. Set up PostgreSQL, Redis, login email
   delivery, NEXTAUTH_URL, NEXTAUTH_SECRET, CRON_SECRET, and ENCRYPTION_KEY.
   Keep ENCRYPTION_KEY identical on web and worker. Run Prisma generation and
   migrations. Never commit credentials or print saved secrets.

4. Run/deploy BOTH processes. Confirm /api/health reports a healthy worker.

5. Connect the chosen provider:
   - Zernio: skip all Meta app secrets and own-app review steps. In Settings,
     have the workspace owner/admin save an unrestricted read/write API key
     with Inbox access, select an existing profile, and let OpenReply register
     its webhook. Select an existing Instagram account or use the Zernio
     connection flow to add one, then import it. Keep campaign automation in
     OpenReply; do not create a duplicate campaign in Zernio.
   - Direct Meta: follow the Meta app section in docs/setup.md. Ask for Meta
     secrets only on this path. Configure the redirect, webhook, tester roles,
     and publishing; explain Advanced Access/App Review where required.

6. Test a campaign with keyword TEST. Have a DIFFERENT Instagram account
   comment on the selected post. Confirm a DM and a SENT row in DM Logs.
   Diagnose with WebhookEvent, DmLog, OperationalEvent, and /api/health.

Rules:
- Instagram account requirements, messaging windows, permissions, and rate
  limits apply with either provider. Never promise a policy bypass.
- Do not invent dashboard steps. Ask if a screen differs from the guide.
- Do not put sponsorship or provider branding into customer DMs.
- Keep secrets in trusted secret settings. Rotate anything exposed.

Start by reading the docs, then ask me question 1.
```

By the end, `/api/health` returns `status: ok` with `worker.healthy: true`, and a comment with your keyword from a second account produces a `SENT` row in the DM logs. If you get there, you are done.

## Letting other people use your instance

**Direct Meta:** Everything above is enough to run OpenReply for your own accounts, or a handful of accounts you add as testers. No App Review needed.

For a stranger to connect through your own Meta app, Meta requires App Review granting Advanced Access on the messaging and comments permissions. That means:

- A screencast of the full flow working, recorded on real accounts in one take.
- A written justification for each permission. Drafts are in [../META_APP_REVIEW.md](../META_APP_REVIEW.md).
- Business verification, which asks for a document proving a legal business entity: a business registration or license, articles of incorporation, a business tax document, or a business bank statement.

Meta scrutinizes automated-DM apps and often rejects the first submission, so budget for a resubmit. If you do not have a registered business, most self-hosters skip this entirely by running their own instance for their own account, which never needs review.

For Zernio connections, you use its managed connection flow instead of your own Meta app review. Your instance is still self-hosted, and each workspace owner/admin configures its Zernio connection. Platform rules and provider limits still apply.

## Security notes

- `.env` is gitignored. Keep it that way.
- Rotate any secret that has been pasted anywhere it could be logged, including a chat with an AI assistant.
- Instagram tokens are encrypted at rest with `ENCRYPTION_KEY`. Losing or changing it means every connected account has to reconnect.
