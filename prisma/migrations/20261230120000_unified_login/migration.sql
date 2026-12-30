-- Both columns are nullable and nothing is backfilled, so the previous release
-- keeps running against this schema.
CREATE TYPE "MetaLogin" AS ENUM ('INSTAGRAM', 'UNIFIED');

ALTER TABLE "SocialAccount"
  ADD COLUMN "metaLogin" "MetaLogin",
  ADD COLUMN "metaBusinessId" TEXT;
