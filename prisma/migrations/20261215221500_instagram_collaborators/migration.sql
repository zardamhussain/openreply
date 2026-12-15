-- Instagram collaborators invited to co-author a scheduled/published post.
ALTER TABLE "ScheduledPostTarget" ADD COLUMN "collaborators" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
