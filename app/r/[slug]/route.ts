import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db/client";
import {
  getRequestIp,
  hashClickIp,
  parseRecipientToken,
} from "@/lib/tracking/server";
import { appendUtmParams } from "@/lib/tracking/utm";

type RedirectRouteProps = {
  params: Promise<{ slug: string }>;
};

export async function GET(request: NextRequest, { params }: RedirectRouteProps) {
  const { slug } = await params;
  const trackedLink = await prisma.trackedLink.findUnique({
    where: { slug },
    select: {
      id: true,
      workspaceId: true,
      automationId: true,
      destinationUrl: true,
      automation: {
        select: {
          socialAccountId: true,
          utmCampaign: true,
          utmContent: true,
          socialAccount: {
            select: {
              platform: true,
              username: true,
            },
          },
        },
      },
    },
  });

  if (!trackedLink) {
    return NextResponse.redirect(new URL("/", request.url), { status: 302 });
  }

  await prisma.linkClick.create({
    data: {
      workspaceId: trackedLink.workspaceId,
      automationId: trackedLink.automationId,
      socialAccountId: trackedLink.automation.socialAccountId,
      trackedLinkId: trackedLink.id,
      ipHash: hashClickIp(getRequestIp(request)),
      recipientHash: parseRecipientToken(
        new URL(request.url).searchParams.get("r")
      ),
      userAgent: request.headers.get("user-agent"),
      referrer: request.headers.get("referer"),
    },
  });

  const redirectUrl = appendUtmParams(trackedLink.destinationUrl, {
    platform: trackedLink.automation.socialAccount?.platform,
    account: trackedLink.automation.socialAccount?.username,
    utmCampaign: trackedLink.automation.utmCampaign,
    utmContent: trackedLink.automation.utmContent,
  });

  return NextResponse.redirect(redirectUrl, { status: 302 });
}
