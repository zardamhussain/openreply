-- Saved Instagram/Zernio answers for Overview and Inbox. New table only.
CREATE TABLE "ProviderSnapshot" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "socialAccountId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "key" TEXT NOT NULL DEFAULT '',
    "data" JSONB,
    "fetchedAt" TIMESTAMP(3),
    "attemptedAt" TIMESTAMP(3),
    "invalidatedAt" TIMESTAMP(3),
    "nextAttemptAt" TIMESTAMP(3),
    "failures" INTEGER NOT NULL DEFAULT 0,
    "errorCode" TEXT,
    "errorMessage" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ProviderSnapshot_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ProviderSnapshot_socialAccountId_kind_key_key" ON "ProviderSnapshot"("socialAccountId", "kind", "key");

ALTER TABLE "ProviderSnapshot" ADD CONSTRAINT "ProviderSnapshot_socialAccountId_fkey" FOREIGN KEY ("socialAccountId") REFERENCES "SocialAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;
