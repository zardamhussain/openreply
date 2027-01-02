import {
  MetaApiError,
  RateLimitError,
  TokenExpiredError,
} from "@/lib/meta/client";

import { retryAfterMs } from "@/lib/posts/retry-after";
import { readZernioFailure, type ProviderFailure } from "@/lib/provider-errors/failure";
import { readErrorBody } from "@/lib/provider-errors/read-body";
import { noteZernioResponse } from "./rate-window";

export class ZernioRateLimitError extends RateLimitError {
  failure?: ProviderFailure;
  constructor(message:string, public retryAfterMs?:number) { super(message); }
}

// `message` stays this fixed text: other code matches on error messages. What
// the provider said is in `failure`, already reduced to safe fields.
export class ZernioApiError extends MetaApiError {
  failure?: ProviderFailure;
  constructor(status: number, failure?: ProviderFailure) {
    super(
      status,
      undefined,
      undefined,
      `Zernio request failed (HTTP ${status})`
    );
    this.name = "ZernioApiError";
    this.failure = failure;
  }
}

/** Strings of the request, which an error text could repeat. */
function privateStrings(value: unknown): string[] {
  if (typeof value === "string") return value.length >= 8 ? [value] : [];
  if (typeof value !== "object" || value === null) return [];
  return Object.values(value).flatMap(privateStrings);
}

/**
 * Zernio refuses the same text and media for one account within 24 hours. Its
 * other 409 answers (a request still being processed, a parked account, a taken
 * queue slot) pass with time, so they stay a plain ZernioApiError.
 */
export class ZernioDuplicateError extends ZernioApiError {
  constructor(failure?: ProviderFailure) {
    super(409, failure);
    this.name = "ZernioDuplicateError";
  }
}

export class ZernioDeliveryUnconfirmedError extends ZernioApiError {
  constructor(failure?: ProviderFailure) {
    super(502, failure);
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
    throw new ZernioApiError(502, readZernioFailure({}));
  });
  noteZernioResponse({
    apiKey,
    path,
    status: response.status,
    headers: response.headers,
    retryAfterMs: retryAfterMs(response.headers?.get("retry-after") ?? null),
  });
  // Responses can contain platform credentials. Only the fields that
  // readZernioFailure picks and cleans may leave this function.
  if (!response.ok) {
    const message = `Zernio request failed (HTTP ${response.status})`;
    const retryMs = retryAfterMs(response.headers?.get("retry-after") ?? null);
    const failure = readZernioFailure({
      status: response.status,
      body: await readErrorBody(response),
      retryAfterMs: retryMs,
      hide: [apiKey, ...privateStrings(body)],
    });
    if (response.status === 429)
      throw Object.assign(new ZernioRateLimitError(message, retryMs), { failure });
    if (response.status === 401)
      throw Object.assign(new TokenExpiredError(message), { failure });
    if (response.status === 409 && failure.code === "duplicate_content")
      throw new ZernioDuplicateError(failure);
    throw new ZernioApiError(response.status, failure);
  }
  if (response.status === 204) return undefined as T;
  return response.json().catch(() => {
    throw new ZernioApiError(502, readZernioFailure({ status: response.status }));
  }) as Promise<T>;
}
