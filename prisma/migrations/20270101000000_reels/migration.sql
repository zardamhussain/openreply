CREATE TABLE "ReelTracker" (
 "id" TEXT PRIMARY KEY, "account" TEXT NOT NULL, "post" TEXT NOT NULL,
 "published" TIMESTAMP(3) NOT NULL, "snapshot" TEXT NOT NULL,
 "due" TIMESTAMP(3) NOT NULL, "lease" TIMESTAMP(3), "failures" INTEGER NOT NULL DEFAULT 0,
 "revision" INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX "ReelTracker_due_idx" ON "ReelTracker" ("due");
CREATE TABLE "ReelBinding" (
 "id" TEXT PRIMARY KEY, "media" TEXT NOT NULL,
 "code" TEXT NOT NULL REFERENCES "ReelTracker"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "ReelBinding_code_idx" ON "ReelBinding" ("code");
