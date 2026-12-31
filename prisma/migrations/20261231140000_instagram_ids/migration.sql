-- One Instagram account can have two IDs: Meta's professional account ID, and
-- the app-scoped ID that Zernio's Instagram login reports. Both columns are
-- nullable and the previous release never writes them, so it keeps running
-- against this schema.
ALTER TABLE "SocialAccount"
  ADD COLUMN "instagramId" TEXT,
  ADD COLUMN "zernioUserId" TEXT;

-- Where the stored ID already is the professional one. Such IDs start with 1784
-- and have 17 digits; "platformUserId" is unique, so no two rows can clash.
UPDATE "SocialAccount" SET "instagramId" = "platformUserId"
WHERE "platform" = 'INSTAGRAM' AND "platformUserId" ~ '^1784[0-9]{13}$';

CREATE UNIQUE INDEX "SocialAccount_platform_instagramId_key" ON "SocialAccount"("platform", "instagramId");
CREATE UNIQUE INDEX "SocialAccount_platform_zernioUserId_key" ON "SocialAccount"("platform", "zernioUserId");
