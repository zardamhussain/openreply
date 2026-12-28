-- The owner marks a post as AI-generated; each platform then shows its own label.
-- A constant default needs no table rewrite, and older app code can ignore the column.
ALTER TABLE "ScheduledPost" ADD COLUMN "aiGenerated" BOOLEAN NOT NULL DEFAULT false;
