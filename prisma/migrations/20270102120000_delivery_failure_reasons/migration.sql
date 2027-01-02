-- Why Zernio or Meta refused a delivery. Additive and nullable: rows from
-- before this keep NULL, which means "not recorded".
ALTER TABLE "DeliveryLog" ADD COLUMN "failureReason" TEXT;
ALTER TABLE "DeliveryLog" ADD COLUMN "failure" JSONB;
ALTER TABLE "DeliveryLog" ADD COLUMN "dmStoppedAt" TIMESTAMP(3);
ALTER TABLE "DeliveryLog" ADD COLUMN "publicReplyFailure" JSONB;
