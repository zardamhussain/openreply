# Stack

Everything OpenReply needs to run, in one place: the application libraries, the
runtime processes, and the specific (free) services this instance is deployed on.
For the step-by-step setup, see [setup.md](setup.md).

## Application

| Layer | Tool |
| --- | --- |
| Framework | Next.js 16 (App Router, Turbopack) + React 19 |
| Language | TypeScript 5 |
| ORM / DB | Prisma 7 with the `@prisma/adapter-pg` driver, PostgreSQL |
| Queue | BullMQ 5 on Redis, via `ioredis` |
| Auth | Auth.js / NextAuth 5 (email magic links) |
| Email | Resend (default) or Postmark (selected with `EMAIL_PROVIDER`) |
| Validation | Zod 4 |
| Charts | Recharts 3 |
| Styling | Tailwind CSS 4 |
| Tests | Vitest 4 |
| Worker runtime | `tsx` (runs `worker/dm-worker.ts`) |
| Instagram | Official Meta Graph API (Unified Login, or the original Instagram Login) |

## Runtime — two processes, two datastores

- **Web app + API** (`npm run dev` / `npm start`): Next.js. Serves the dashboard,
  the OAuth callback, and the incoming webhook. Serverless-friendly; runs on Vercel.
- **Worker** (`npm run worker`): a long-running Node process. Consumes the send
  queue, sends the DMs, runs the polling reconciler, and performs the follow-gate
  `is_user_follow_business` checks. **Must stay always-on**, so it cannot run on
  Vercel — it needs an always-on host.
- **PostgreSQL**: campaigns, DM logs, accounts, sessions, tracked links, click events,
  and the saved copy of the Instagram results and Inbox data (see below).
- **Redis**: the BullMQ send queue and the per-account rate limiter. Must speak the
  native Redis protocol over TCP (an HTTP-only Redis will not work with BullMQ).

The web app and the worker must share the same `DATABASE_URL`, `REDIS_URL`, and
`ENCRYPTION_KEY`. The web app stores the encrypted Instagram token; the worker
decrypts it to send. Different keys mean every send fails to decrypt.

## Saved Instagram results and Inbox data

The Instagram part of Home and the Inbox answer from the `ProviderSnapshot` table, so they open at once
even when Instagram or Zernio is slow or failing. `lib/provider-data/` holds it all.

- **Refresh**: a page that reads data past its age (Inbox 1 minute, Home 15
  minutes) queues a job on the `provider-refresh` BullMQ queue. The worker runs it,
  apart from the DM queue. One job per account and view, however many tabs ask.
- **New messages**: webhooks and sent replies are written into the saved copy
  directly, with no provider call, and mark it for a refresh.
- **Limits**: of Zernio's 60 requests a minute, refreshes use at most 20, plus 30
  analytics requests, which Zernio counts apart. Refreshes and the comment sweep
  together use at most half of the 60, and both stop while less than half is
  left, so comment and DM automations go first. See `lib/zernio/rate-window.ts`.
- **Failures**: the saved copy stays, with its age and the reason in `freshness`.
- **Deletion**: rows belong to the account and go when it is disconnected.
- **The worker must be running**. Without it, saved data stays as it is and a first
  visit reports that the worker is not running.

## Reference free deployment

The zero-cost stack this instance runs on. Alternatives (e.g. Railway for the
worker + Postgres + Redis) are covered in [setup.md](setup.md).

| Piece | Service | Free tier |
| --- | --- | --- |
| Web app | Vercel (Hobby) | Free |
| PostgreSQL | Neon | Free (~0.5 GB) |
| Redis | Redis Cloud (Essentials) | Free (30 MB, TCP) |
| Worker (24/7) | Oracle Cloud "Always Free" VM (VM.Standard.E2.1.Micro, Ubuntu 22.04, kept alive with `pm2`) | Free forever |
| Login email | Resend or Postmark | Depends on the selected provider's plan |
| Instagram API | Meta app with Unified Login | Free |

## Environment variables

Names only — values live in `.env` (gitignored) or the host's env settings, never
in the repo. Full descriptions are in [setup.md](setup.md#environment-variables).

`NEXTAUTH_URL`, `NEXTAUTH_SECRET`, `CRON_SECRET`, `ENCRYPTION_KEY`, `DATABASE_URL`,
`REDIS_URL`, `EMAIL_PROVIDER`, `RESEND_API_KEY`, `AUTH_POSTMARK_KEY`, `EMAIL_FROM`, `META_APP_ID`, `META_LOGIN_CONFIG_ID`,
`META_UNIFIED_GRAPH_API_VERSION`, `META_GRAPH_API_VERSION`, `INSTAGRAM_APP_ID`, `INSTAGRAM_APP_SECRET`, `FACEBOOK_APP_SECRET`,
`WEBHOOK_VERIFY_TOKEN`.
