-- Both columns are nullable and nothing is backfilled, so the previous release
-- keeps running against this schema.
ALTER TABLE "ScheduledPostTarget"
  ADD COLUMN "switchStartedAt" TIMESTAMP(3),
  ADD COLUMN "zernioDraftId" TEXT;
