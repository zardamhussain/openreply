-- Both columns are nullable and nothing is backfilled, so the previous release
-- keeps running against this schema.
ALTER TABLE "SocialAccount"
  ADD COLUMN "providerChangedAt" TIMESTAMP(3),
  ADD COLUMN "personIdsMatch" BOOLEAN;
