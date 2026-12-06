-- YouTube publishes one video per post, so a target carries the video details
-- YouTube requires: the title, who can watch it, and the channel's category.
ALTER TYPE "SocialPlatform" ADD VALUE IF NOT EXISTS 'YOUTUBE';

ALTER TABLE "ScheduledPostTarget" ADD COLUMN "videoTitle" TEXT;
ALTER TABLE "ScheduledPostTarget" ADD COLUMN "videoVisibility" TEXT;
ALTER TABLE "ScheduledPostTarget" ADD COLUMN "videoCategoryId" TEXT;
ALTER TABLE "ScheduledPostTarget" ADD COLUMN "videoMadeForKids" BOOLEAN;
ALTER TABLE "ScheduledPostTarget" ADD COLUMN "videoSyntheticMedia" BOOLEAN;
