import { afterEach, describe, expect, it, vi } from "vitest";
import { handleResponse, MetaApiError, PermissionError, TokenExpiredError } from "@/lib/meta/client";
import {
  ZernioApiError,
  ZernioDuplicateError,
  ZernioRateLimitError,
  zernioRequest,
} from "@/lib/zernio/client";
import { sendPrivateReplyWithButton } from "@/lib/instagram/send-messages";
import { ZernioDeliveryUnconfirmedError } from "@/lib/zernio/client";
import { describeDelivery, failureDetail } from "@/lib/provider-errors/describe";
import {
  classifyFailure,
  failureOf,
  isFinalRefusal,
  readZernioFailure,
  type ProviderFailure,
} from "@/lib/provider-errors/failure";
import { safeMessage } from "@/lib/provider-errors/redact";

afterEach(() => vi.unstubAllGlobals());

const API_KEY = "workspace-private-key";
const TOKEN = "EAABsbCS1iHgBAOZCtoken0123456789abcdef";

/** The error zernioRequest throws for this answer. */
async function refused(body: BodyInit | null, init: ResponseInit): Promise<Error> {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(body, init)));
  return zernioRequest({
    apiKey: API_KEY,
    path: "/inbox/comments/1/2/private-reply",
    method: "POST",
    body: { accountId: "a", message: "My secret offer text" },
  }).then(
    () => {
      throw new Error("expected a failure");
    },
    (error) => error
  );
}
const json = (body: unknown, status = 400, headers = {}) =>
  refused(JSON.stringify(body), { status, headers });

// The v1 examples of https://zernio.com/openapi.json.
const followGated = {
  error: "Instagram refused this private reply because it carries a card, buttons or an attachment and the commenter does not follow this account.",
  type: "platform_error",
  code: "platform_api_error",
  platform: "instagram",
  platformError: {
    code: 2, error_subcode: 1545133, is_transient: false, message: "Service temporarily unavailable",
    error_user_title: "Your message can't be delivered",
    error_user_msg: "You can't send media to Jane Doe unless they follow you.",
  },
  details: { privateReplyConsumed: true },
};

describe("what is kept from a Zernio answer", () => {
  it("keeps only the allowed fields", async () => {
    const error = await json({
      ...followGated,
      platformError: { ...followGated.platformError, fbtrace_id: "AbCdEfGhIjK" },
      access_token: TOKEN,
      unexpected: { nested: "value" },
    });
    expect(error).toBeInstanceOf(ZernioApiError);
    expect(error.message).toBe("Zernio request failed (HTTP 400)");
    expect(failureOf(error)).toEqual({
      source: "ZERNIO", status: 400, code: "platform_api_error", type: "platform_error",
      platformCode: 2, platformSubcode: 1545133, privateReplyConsumed: true,
      message: followGated.error, traceId: "AbCdEfGhIjK",
    });
  });

  it("reads the other spellings: subcode, fbtraceId, and the nested v2 body", () => {
    expect(
      readZernioFailure({ status: 403, body: { platformError: { code: 10, subcode: 2534022, fbtraceId: "Trace_123" } } })
    ).toMatchObject({ platformCode: 10, platformSubcode: 2534022, traceId: "Trace_123" });
    expect(
      readZernioFailure({
        status: 400,
        body: { error: { code: "platform_api_error", message: "Invalid", requestId: "8f56bd1c-05a6", details: { privateReplyConsumed: true, platformError: { code: 100, error_subcode: 33 } } } },
      })
    ).toMatchObject({ code: "platform_api_error", message: "Invalid", platformSubcode: 33, privateReplyConsumed: true, traceId: "8f56bd1c-05a6" });
  });

  it("drops secrets, links, emails, names and our own text from every field", async () => {
    const error = await json({
      error: `Token ${TOKEN} of ann@example.com failed at https://graph.test/x?access_token=abc for @jane.doe: My secret offer text (${API_KEY}) access_token=short Bearer abc`,
      code: TOKEN,
      type: "has spaces",
      platformError: { code: "not a number", error_subcode: { a: 1 }, fbtrace_id: API_KEY },
    });
    const kept = JSON.stringify(failureOf(error)) + error.message + error.stack;
    for (const secret of [TOKEN, "EAAB", "ann@", "example.com", "graph.test", "abc", "jane", "offer", API_KEY, "short"])
      expect(kept).not.toContain(secret);
    expect(Object.keys(failureOf(error)!).sort()).toEqual(["message", "source", "status"]);
  });

  it("does not keep Meta's text for the person, which can name them", () => {
    const named = { ...followGated, error: followGated.platformError.error_user_msg };
    expect(readZernioFailure({ status: 400, body: named }).message).toBe("Service temporarily unavailable");
    expect(safeMessage("You can't send media to Jane Doe unless they follow you.")).not.toContain("Jane");
  });

  it.each([
    ["empty", ""],
    ["HTML", `<html><body>${TOKEN}</body></html>`],
    ["half a JSON", '{"error":"cut'],
    ["an array", "[1,2]"],
    ["null", "null"],
    ["a string", '"text"'],
    ["huge", JSON.stringify({ error: "x".repeat(300_000), code: "platform_api_error" })],
  ])("survives a body that is %s", async (_, body) => {
    const error = await refused(body, { status: 400 });
    expect(error).toBeInstanceOf(ZernioApiError);
    expect(failureOf(error)).toEqual({ source: "ZERNIO", status: 400 });
  });

  it("caps the message, and never leaves the start of a cut token", () => {
    expect(safeMessage("word ".repeat(100))!.length).toBeLessThanOrEqual(200);
    expect(safeMessage(`${"a".repeat(3_990)} ${TOKEN}`)).not.toContain("EAA");
    expect(safeMessage("needs instagram_business_manage_messages")).toContain("instagram_business_manage_messages");
    expect(safeMessage("a\u0000b")).toBe("a b");
  });
});

describe("behaviour that must not change", () => {
  it("401, 409, 429 and 5xx keep their classes", async () => {
    expect(await json({}, 401)).toBeInstanceOf(TokenExpiredError);
    expect(await json({ code: "duplicate_content" }, 409)).toBeInstanceOf(ZernioDuplicateError);
    const parked = await json({ code: "account_parked" }, 409);
    expect(parked).toBeInstanceOf(ZernioApiError);
    expect(parked).not.toBeInstanceOf(ZernioDuplicateError);
    const limited = await json({ details: { privateReplyOutcome: "not_sent" } }, 429, { "retry-after": "30" });
    expect(limited).toBeInstanceOf(ZernioRateLimitError);
    expect(limited).toMatchObject({ retryAfterMs: 30_000, failure: { retryAfterMs: 30_000 } });
    expect(await json({}, 502)).toMatchObject({ code: 502 });
  });

  it("a 502 on a send stays unconfirmed and now says why", async () => {
    vi.stubGlobal("fetch", vi.fn(async () =>
      Response.json({ code: "platform_api_error", platformError: { code: 1 } }, { status: 502 })));
    const send = sendPrivateReplyWithButton({
      context: { provider: "ZERNIO", apiKey: API_KEY, accountId: "a" } as never,
      instagramAccountId: "ig", commentId: "c", text: "t", buttonTitle: "b", payload: "p",
    });
    await expect(send).rejects.toBeInstanceOf(ZernioDeliveryUnconfirmedError);
    await expect(send).rejects.toMatchObject({ failure: { status: 502, platformCode: 1 } });
  });

  it("a network failure has no status", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error(`connect ${TOKEN}`); }));
    const error = await zernioRequest<never>({ apiKey: API_KEY, path: "/x" }).catch((e) => e);
    expect(error).toMatchObject({ code: 502, failure: { source: "ZERNIO" } });
    expect(classifyFailure(error.failure)).toBe("TEMPORARY");
  });
});

describe("direct Meta errors", () => {
  const meta = (error: unknown, status = 400) =>
    handleResponse<never>(Response.json({ error }, { status })).catch((e) => e);

  it("cleans the message and keeps the codes", async () => {
    const error = await meta({ message: `Bad token ${TOKEN}`, type: "OAuthException", code: 100, error_subcode: 2534025, fbtrace_id: "Trace_123" });
    expect(error).toBeInstanceOf(PermissionError);
    expect(error.message).not.toContain(TOKEN);
    expect(error.message).toContain("[code=100 sub=2534025 type=OAuthException trace=Trace_123]");
    expect(error.failure).toMatchObject({ source: "META", status: 400, platformCode: 100, platformSubcode: 2534025 });
  });

  it("does not quote an answer it cannot read", async () => {
    const error = await handleResponse<never>(new Response(`${TOKEN} <html>`, { status: 502 })).catch((e) => e);
    expect(error).not.toBeInstanceOf(MetaApiError);
    expect(error.message).toBe("Meta sent an unreadable answer (HTTP 502)");
  });
});

describe("reasons", () => {
  const zernio = (failure: Partial<ProviderFailure>): ProviderFailure => ({ source: "ZERNIO", status: 400, ...failure });

  it.each<[string, ProviderFailure, string, boolean]>([
    ["button to a non-follower", zernio({ platformCode: 2, platformSubcode: 1545133, privateReplyConsumed: true }), "CANNOT_MESSAGE", true],
    ["already replied", zernio({ platformCode: -1, platformSubcode: 2534023, privateReplyConsumed: true }), "PRIVATE_REPLY_USED", true],
    ["consumed, no codes", zernio({ privateReplyConsumed: true }), "PRIVATE_REPLY_USED", true],
    ["already replied, direct Meta", { source: "META", status: 400, platformCode: 100, platformSubcode: 2534023 }, "PRIVATE_REPLY_USED", true],
    ["explicitly not consumed", zernio({ platformSubcode: 2534023, privateReplyConsumed: false }), "UNKNOWN", false],
    ["commenter not found", zernio({ platformCode: 100, platformSubcode: 2534014 }), "CANNOT_MESSAGE", false],
    ["declined", zernio({ platformCode: 200, platformSubcode: 2534066 }), "CANNOT_MESSAGE", false],
    ["declined, direct Meta", { source: "META", status: 400, platformCode: 200, platformSubcode: 2534066 }, "UNKNOWN", false],
    ["too old", zernio({ message: "The comment is older than 7 days." }), "CANNOT_MESSAGE", false],
    ["window closed", zernio({ status: 403, platformCode: 10, platformSubcode: 2534022 }), "CANNOT_MESSAGE", false],
    ["HTTP 429", zernio({ status: 429 }), "RATE_LIMITED", false],
    ["Meta 613", zernio({ platformCode: 613 }), "RATE_LIMITED", false],
    ["HTTP 401", zernio({ status: 401 }), "LOGIN_EXPIRED", false],
    ["v1 upper-case code", zernio({ code: "ACCOUNT_DISCONNECTED" }), "LOGIN_EXPIRED", false],
    ["Meta 190", { source: "META", status: 400, platformCode: 190 }, "LOGIN_EXPIRED", false],
    ["HTTP 502", zernio({ status: 502 }), "TEMPORARY", false],
    ["bare 400", zernio({}), "UNKNOWN", false],
  ])("%s", (_, failure, reason, final) => {
    expect(classifyFailure(failure)).toBe(reason);
    expect(isFinalRefusal(failure)).toBe(final);
  });
});

describe("what DM Logs says", () => {
  it("names the button refusal and shows codes as detail", () => {
    const failure = readZernioFailure({ status: 400, body: followGated });
    const shown = describeDelivery({ failureReason: "CANNOT_MESSAGE", failure, errorMessage: "ZernioApiError 400: Zernio request failed (HTTP 400)" });
    expect(shown.sentence).toMatch(/does not follow the account/);
    expect(shown.detail).toBe(failureDetail(failure));
    expect(shown.detail).toContain("HTTP 400 · platform_api_error · Meta 2/1545133");
  });

  it.each([
    ["ZernioApiError 400: Zernio request failed (HTTP 400)", "The request was refused. The reason was not recorded."],
    ["RateLimitError 368: Zernio request failed (HTTP 429)", "Too many requests were sent in a short time."],
    ["PermissionError 10: Sent outside of allowed window (/v25.0/1/messages) [code=10 sub=2534022 type=OAuthException trace=x]", "Instagram's 24-hour window for messaging this person has closed."],
    ["No Instagram access token available", "The message could not be sent."],
    [null, "The message could not be sent."],
  ])("reads an old row: %s", (errorMessage, sentence) => {
    expect(describeDelivery({ errorMessage }).sentence).toBe(sentence);
  });

  it("does not call an uncertain delivery refused", () => {
    expect(describeDelivery({ failureReason: "TEMPORARY", failure: { source: "ZERNIO", status: 502 }, errorMessage: "x", deliveryUnconfirmed: true }).sentence).toMatch(/not certain/);
  });
});
