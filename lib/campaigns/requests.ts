/** Campaign changes made from the browser. Each throws when it did not work. */
import { clearApiCache } from "@/lib/api-cache";

async function send<T>(url: string, init: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  const body = await res.json();
  if (!res.ok || !body.success) throw new Error(body.error ?? res.statusText);
  clearApiCache();
  return body.data;
}

export function setCampaignActive(id: string, isActive: boolean) {
  return send(`/api/automations?id=${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ isActive }),
  });
}

export function deleteCampaign(id: string) {
  return send(`/api/automations?id=${id}`, { method: "DELETE" });
}

/**
 * The copy is made server-side from the stored campaign, so settings the pages
 * never load still come along.
 */
export function duplicateCampaign(id: string) {
  return send<{ id: string }>(`/api/automations/duplicate?id=${id}`, {
    method: "POST",
  });
}
