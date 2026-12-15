import { describe, expect, it } from "vitest";
import {
  appendUtmParams,
  buildUtmSource,
  normalizeUtmAccount,
  normalizeUtmPlatform,
  normalizeUtmValue,
} from "../lib/tracking/utm";

describe("UTM normalization", () => {
  it("enforces lowercase and replaces spaces with underscores", () => {
    expect(normalizeUtmValue("Christmas Bad Santa")).toBe(
      "christmas_bad_santa"
    );
    expect(normalizeUtmValue("  Content   Version 2  ")).toBe(
      "content_version_2"
    );
    expect(normalizeUtmValue("   ")).toBeNull();
    expect(normalizeUtmValue(null)).toBeNull();
  });

  it("strips leading @ from social account handles", () => {
    expect(normalizeUtmAccount("@PhotoGPT_Official")).toBe("photogpt_official");
    expect(normalizeUtmAccount("PhotoGPT Official")).toBe("photogpt_official");
  });

  it("supports instagram, threads, and youtube platforms only", () => {
    expect(normalizeUtmPlatform("INSTAGRAM")).toBe("instagram");
    expect(normalizeUtmPlatform("THREADS")).toBe("threads");
    expect(normalizeUtmPlatform("YOUTUBE")).toBe("youtube");
    expect(normalizeUtmPlatform("tiktok")).toBeNull();
  });

  it("builds utm_source as {platform}_{account}", () => {
    expect(buildUtmSource("INSTAGRAM", "photogpt_official")).toBe(
      "instagram_photogpt_official"
    );
    expect(buildUtmSource("THREADS", "@PhotoGPT Official")).toBe(
      "threads_photogpt_official"
    );
    expect(buildUtmSource("YOUTUBE", "PhotoGPT")).toBe("youtube_photogpt");
    expect(buildUtmSource("TIKTOK", "photogpt")).toBeNull();
  });
});

describe("appendUtmParams", () => {
  it("formats standard web links with utm_source, utm_medium, and utm_campaign", () => {
    expect(
      appendUtmParams("https://photogptai.com/", {
        platform: "INSTAGRAM",
        account: "photogpt_official",
        utmCampaign: "Christmas Bad Santa",
      })
    ).toBe(
      "https://photogptai.com/?utm_source=instagram_photogpt_official&utm_medium=open_reply&utm_campaign=christmas_bad_santa"
    );
  });

  it("includes optional utm_content when provided and omits it when empty", () => {
    expect(
      appendUtmParams("https://photogptai.com/", {
        platform: "THREADS",
        account: "photogpt_official",
        utmCampaign: "christmas_bad_santa",
        utmContent: "Content Version",
      })
    ).toBe(
      "https://photogptai.com/?utm_source=threads_photogpt_official&utm_medium=open_reply&utm_campaign=christmas_bad_santa&utm_content=content_version"
    );

    expect(
      appendUtmParams("https://photogptai.com/", {
        platform: "YOUTUBE",
        account: "photogpt_official",
        utmCampaign: "christmas_bad_santa",
        utmContent: "   ",
      })
    ).toBe(
      "https://photogptai.com/?utm_source=youtube_photogpt_official&utm_medium=open_reply&utm_campaign=christmas_bad_santa"
    );
  });

  it("preserves existing query params and hash fragments on web URLs", () => {
    expect(
      appendUtmParams("https://photogptai.com/pricing?plan=pro#checkout", {
        platform: "INSTAGRAM",
        account: "photogpt_official",
        utmCampaign: "winter sale",
      })
    ).toBe(
      "https://photogptai.com/pricing?plan=pro&utm_source=instagram_photogpt_official&utm_medium=open_reply&utm_campaign=winter_sale#checkout"
    );
  });

  it("formats Google Play Store links with a URL-encoded referrer parameter", () => {
    expect(
      appendUtmParams(
        "https://play.google.com/store/apps/details?id=com.taic.photogptai",
        {
          platform: "INSTAGRAM",
          account: "photogpt_official",
          utmCampaign: "Christmas Bad Santa",
        }
      )
    ).toBe(
      "https://play.google.com/store/apps/details?id=com.taic.photogptai&referrer=utm_source%3Dinstagram_photogpt_official%26utm_medium%3Dopen_reply%26utm_campaign%3Dchristmas_bad_santa"
    );
  });

  it("includes optional utm_content in Play Store referrer when provided", () => {
    expect(
      appendUtmParams(
        "https://play.google.com/store/apps/details?id=com.taic.photogptai",
        {
          platform: "YOUTUBE",
          account: "photogpt_official",
          utmCampaign: "christmas_bad_santa",
          utmContent: "reel v2",
        }
      )
    ).toBe(
      "https://play.google.com/store/apps/details?id=com.taic.photogptai&referrer=utm_source%3Dyoutube_photogpt_official%26utm_medium%3Dopen_reply%26utm_campaign%3Dchristmas_bad_santa%26utm_content%3Dreel_v2"
    );
  });

  it("preserves non-UTM params inside an existing Play Store referrer", () => {
    expect(
      appendUtmParams(
        "https://play.google.com/store/apps/details?id=com.taic.photogptai&referrer=anid%3Dadmob",
        {
          platform: "INSTAGRAM",
          account: "photogpt_official",
          utmCampaign: "launch",
        }
      )
    ).toBe(
      "https://play.google.com/store/apps/details?id=com.taic.photogptai&referrer=anid%3Dadmob%26utm_source%3Dinstagram_photogpt_official%26utm_medium%3Dopen_reply%26utm_campaign%3Dlaunch"
    );
  });

  it("returns invalid URLs unchanged", () => {
    expect(
      appendUtmParams("not-a-url", {
        platform: "INSTAGRAM",
        account: "photogpt_official",
        utmCampaign: "test",
      })
    ).toBe("not-a-url");
  });
});
