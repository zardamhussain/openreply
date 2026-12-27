/**
 * In-memory cache for the dashboard's own GET endpoints.
 *
 * Coming back to a page shows the last response at once while a fresh one
 * loads. Identical requests in flight are shared. Nothing is persisted, so a
 * full page load starts empty. Clear it after a change the lists must reflect,
 * and whenever the workspace or user changes.
 */
const responses = new Map<string, unknown>();
let inFlight = new Map<string, Promise<unknown>>();

/** The last successful response body for a URL, if there is one. */
export function peekApi<T>(url: string): T | undefined {
  return responses.get(url) as T | undefined;
}

/** Always asks the server, and resolves to the parsed response body. */
export function fetchApi<T>(url: string): Promise<T> {
  const requests = inFlight;
  const pending = requests.get(url);
  if (pending) return pending as Promise<T>;

  const request = fetch(url, { cache: "no-store" })
    .then((res) => res.json())
    .then((body) => {
      // Cleared since this started: the answer may already be out of date.
      if (requests === inFlight && body?.success) responses.set(url, body);
      return body;
    })
    .finally(() => requests.delete(url));
  requests.set(url, request);
  return request;
}

export function clearApiCache(): void {
  responses.clear();
  inFlight = new Map();
}
