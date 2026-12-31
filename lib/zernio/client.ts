import {
  MetaApiError,
  RateLimitError,
  TokenExpiredError,
} from "@/lib/meta/client";

import { retryAfterMs } from "@/lib/posts/retry-after";
import { noteZernioResponse } from "./rate-window";

export class ZernioRateLimitError extends RateLimitError {
  constructor(message:string, public retryAfterMs?:number) { super(message); }
}

export class ZernioApiError extends MetaApiError {
  constructor(status: number) {
    super(
      status,
      undefined,
      undefined,
      `Zernio request failed (HTTP ${status})`
    );
    this.name = "ZernioApiError";
  }
}

/**
 * Zernio refuses the same text and media for one account within 24 hours. Its
 * other 409 answers (a request still being processed, a parked account, a taken
 * queue slot) pass with time, so they stay a plain ZernioApiError.
 */
export class ZernioDuplicateError extends ZernioApiError {
  constructor() {
    super(409);
    this.name = "ZernioDuplicateError";
  }
}

export class ZernioDeliveryUnconfirmedError extends ZernioApiError {
  constructor() {
    super(502);
    this.name = "ZernioDeliveryUnconfirmedError";
    this.message =
      "Message delivery is unconfirmed. Inspect the Instagram inbox before retrying.";
  }
}

export async function zernioRequest<T>({
  apiKey,
  path,
  method = "GET",
  body,
  idempotencyKey,
}: {
  apiKey: string;
  path: string;
  method?: "GET" | "POST" | "PUT" | "DELETE";
  body?: unknown;
  idempotencyKey?: string;
}): Promise<T> {
  if (!path.startsWith("/") || path.startsWith("//"))
    throw new Error("Invalid Zernio API path");
  const response = await fetch(`https://zernio.com/api/v1${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    cache: "no-store",
    signal: AbortSignal.timeout(30_000),
  }).catch(() => {
    throw new ZernioApiError(502);
  });
  noteZernioResponse({
    apiKey,
    path,
    status: response.status,
    headers: response.headers,
    retryAfterMs: retryAfterMs(response.headers?.get("retry-after") ?? null),
  });
  // Responses can contain platform credentials. Only the HTTP classification is
  // safe to persist in job errors or return to the browser.
  if (!response.ok) {
    const message = `Zernio request failed (HTTP ${response.status})`;
    if (response.status === 429) throw new ZernioRateLimitError(message,retryAfterMs(response.headers.get("retry-after")));
    if (response.status === 401) throw new TokenExpiredError(message);
    // Compared here and then dropped, so nothing from the response is kept.
    if (response.status === 409) {
      const body = (await response.json().catch(() => null)) as { code?: unknown } | null;
      if (body?.code === "duplicate_content") throw new ZernioDuplicateError();
    }
    throw new ZernioApiError(response.status);
  }
  if (response.status === 204) return undefined as T;
  return response.json().catch(() => {
    throw new ZernioApiError(502);
  }) as Promise<T>;
}
