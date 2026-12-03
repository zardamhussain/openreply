-- CreateEnum
CREATE TYPE "PublishingStatus" AS ENUM ('DRAFT', 'SCHEDULED', 'PREPARING', 'PUBLISHING', 'PUBLISHED', 'RETRY_PENDING', 'PUBLICATION_UNKNOWN', 'FAILED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "ActivationStatus" AS ENUM ('NOT_CONFIGURED', 'PENDING', 'ACTIVATING', 'ACTIVE', 'RETRY_PENDING', 'FAILED');

-- AlterTable
ALTER TABLE "SocialAccount" ADD COLUMN     "publishingGranted" BOOLEAN;

-- CreateTable
CREATE TABLE "ScheduledPost" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "createdById" TEXT,
    "caption" TEXT NOT NULL DEFAULT '',
    "originalScheduledAt" TIMESTAMP(3),
    "requestHash" TEXT,
    "scheduledAt" TIMESTAMP(3),
    "timezone" TEXT NOT NULL DEFAULT 'UTC',
    "revision" INTEGER NOT NULL DEFAULT 1,
    "idempotencyKey" TEXT,
    "cancelledAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ScheduledPost_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ScheduledPostMedia" (
    "id" TEXT NOT NULL,
    "postId" TEXT NOT NULL,
    "storageKey" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "width" INTEGER,
    "height" INTEGER,
    "durationSeconds" DOUBLE PRECISION,
    "position" INTEGER NOT NULL,

    CONSTRAINT "ScheduledPostMedia_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ScheduledPostTarget" (
    "id" TEXT NOT NULL,
    "postId" TEXT NOT NULL,
    "socialAccountId" TEXT,
    "platform" "SocialPlatform" NOT NULL,
    "provider" "AccountProvider" NOT NULL,
    "caption" TEXT,
    "status" "PublishingStatus" NOT NULL DEFAULT 'DRAFT',
    "providerPostId" TEXT,
    "containerId" TEXT,
    "providerState" JSONB,
    "publicationGeneration" INTEGER NOT NULL DEFAULT 1,
    "nativePostId" TEXT,
    "postUrl" TEXT,
    "publishedAt" TIMESTAMP(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastAttemptAt" TIMESTAMP(3),
    "nextAttemptAt" TIMESTAMP(3),
    "lastErrorCode" TEXT,
    "lastError" TEXT,
    "leaseUntil" TIMESTAMP(3),
    "leaseToken" TEXT,
    "campaignConfig" JSONB,
    "campaignStatus" "ActivationStatus" NOT NULL DEFAULT 'NOT_CONFIGURED',
    "campaignId" TEXT,
    "activatedAt" TIMESTAMP(3),
    "commentsRecoveredAt" TIMESTAMP(3),
    "campaignAttempts" INTEGER NOT NULL DEFAULT 0,
    "campaignError" TEXT,

    CONSTRAINT "ScheduledPostTarget_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ScheduledPost_workspaceId_createdAt_id_idx" ON "ScheduledPost"("workspaceId", "createdAt", "id");

-- CreateIndex
CREATE UNIQUE INDEX "ScheduledPost_workspaceId_idempotencyKey_key" ON "ScheduledPost"("workspaceId", "idempotencyKey");

-- CreateIndex
CREATE UNIQUE INDEX "ScheduledPostMedia_postId_position_key" ON "ScheduledPostMedia"("postId", "position");

-- CreateIndex
CREATE UNIQUE INDEX "ScheduledPostTarget_campaignId_key" ON "ScheduledPostTarget"("campaignId");

-- CreateIndex
CREATE INDEX "ScheduledPostTarget_status_nextAttemptAt_id_idx" ON "ScheduledPostTarget"("status", "nextAttemptAt", "id");

-- CreateIndex
CREATE INDEX "ScheduledPostTarget_campaignStatus_nextAttemptAt_idx" ON "ScheduledPostTarget"("campaignStatus", "nextAttemptAt");

-- CreateIndex
CREATE INDEX "ScheduledPostTarget_providerPostId_idx" ON "ScheduledPostTarget"("providerPostId");

-- CreateIndex
CREATE UNIQUE INDEX "ScheduledPostTarget_postId_socialAccountId_key" ON "ScheduledPostTarget"("postId", "socialAccountId");

-- CreateIndex
CREATE INDEX "WebhookEvent_workspaceId_object_createdAt_idx" ON "WebhookEvent"("workspaceId", "object", "createdAt");

-- AddForeignKey
ALTER TABLE "ScheduledPost" ADD CONSTRAINT "ScheduledPost_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ScheduledPost" ADD CONSTRAINT "ScheduledPost_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ScheduledPostMedia" ADD CONSTRAINT "ScheduledPostMedia_postId_fkey" FOREIGN KEY ("postId") REFERENCES "ScheduledPost"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ScheduledPostTarget" ADD CONSTRAINT "ScheduledPostTarget_postId_fkey" FOREIGN KEY ("postId") REFERENCES "ScheduledPost"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ScheduledPostTarget" ADD CONSTRAINT "ScheduledPostTarget_socialAccountId_fkey" FOREIGN KEY ("socialAccountId") REFERENCES "SocialAccount"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ScheduledPostTarget" ADD CONSTRAINT "ScheduledPostTarget_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "Automation"("id") ON DELETE SET NULL ON UPDATE CASCADE;

