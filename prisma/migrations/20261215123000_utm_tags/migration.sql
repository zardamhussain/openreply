-- Campaign-level UTM parameters appended to tracked link redirects.
ALTER TABLE "Automation" ADD COLUMN "utmCampaign" TEXT;
ALTER TABLE "Automation" ADD COLUMN "utmContent" TEXT;
