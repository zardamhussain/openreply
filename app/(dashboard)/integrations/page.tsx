"use client";

import { useEffect, useState } from "react";
import { useI18n } from "@/lib/i18n/provider";

type Key = { id: string; name: string; expiresAt: string; revokedAt: string | null };

export default function IntegrationsPage() {
  const [endpoint,setEndpoint] = useState("/api/mcp");
  const { t, locale } = useI18n();
  const [canManageKeys,setCanManageKeys] = useState(false);
  const [connections,setConnections] = useState<{id:string;client:{name:string}}[]>([]);
  const [keys, setKeys] = useState<Key[]>([]);
  const [name, setName] = useState("");
  const [days, setDays] = useState(30);
  const [token, setToken] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);

  async function load() {
    const response = await fetch("/api/integrations/keys");
    if(response.status===403) {setCanManageKeys(false);return;}
    const data = await response.json();
    if (!response.ok) throw new Error(data.error);
    setCanManageKeys(true);
    setKeys(data.keys);
  }

  async function loadConnections() {
    const response = await fetch("/api/integrations/connections");
    const data = await response.json();
    if (!response.ok) throw new Error(data.error);
    setConnections(data.connections);
  }
  useEffect(() => { setEndpoint(new URL("/api/mcp",window.location.origin).href); void Promise.all([load(), loadConnections()]).catch(e => setNotice(e.message)); }, []);

  async function disconnect(id:string) {
    setBusy(true); setNotice("");
    try {
      const response = await fetch("/api/integrations/connections?id=" + encodeURIComponent(id), {method:"DELETE"});
      if (!response.ok) throw new Error((await response.json()).error);
      await loadConnections();
    } catch (error) { setNotice((error as Error).message); }
    finally { setBusy(false); }
  }

  async function create() {
    if (!window.confirm(t("Create a read-only workspace key for {days} days? Anyone with this key can read your campaigns.", { days }))) return;
    setBusy(true); setToken(""); setNotice("");
    try {
      const response = await fetch("/api/integrations/keys", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, days, scopes: ["campaigns:read"] }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error);
      setToken(data.token);
      await load();
    } catch (error) { setNotice((error as Error).message); }
    finally { setBusy(false); }
  }

  async function revoke(key: Key) {
    if (!window.confirm(t("Revoke this key? Connected clients will lose access immediately."))) return;
    setBusy(true); setNotice("");
    try {
      const response = await fetch(`/api/integrations/keys?id=${encodeURIComponent(key.id)}`, { method: "DELETE" });
      if (!response.ok) throw new Error((await response.json()).error);
      setToken("");
      await load();
    } catch (error) { setNotice((error as Error).message); }
    finally { setBusy(false); }
  }

  return <div className="mx-auto max-w-4xl space-y-6 p-6">
    <h1 className="text-2xl font-semibold">{t("API & MCP")}</h1>
    {notice && <p role="status">{notice}</p>}
    <section className="space-y-3 rounded border border-border p-4">
      <h2 className="font-semibold">Connect an MCP client</h2>
      <p>Add this Streamable HTTP endpoint to your client. Choose OAuth, sign in to OpenReply and approve access to read campaigns in your workspace.</p>
      <input aria-label="MCP endpoint" className="w-full rounded border border-border p-2" readOnly value={endpoint} />
      <h3 className="font-medium">Your connected apps</h3>
      {connections.length === 0 && <p className="text-sm text-muted">No connected apps in this workspace.</p>}
      {connections.map(connection => <div key={connection.id} className="flex items-center gap-3">
        <span>{connection.client.name}</span>
        <button disabled={busy} onClick={() => disconnect(connection.id)} className="text-red-500">Disconnect</button>
      </div>)}
    </section>
    {canManageKeys && <><section className="space-y-3 rounded border border-border p-4">
      <h2 className="font-semibold">REST API keys</h2>
      <label className="block">{t("Key name")}<input maxLength={100} disabled={busy} className="w-full rounded border border-border p-2" value={name} onChange={e => setName(e.target.value)} /></label>
      <label className="block">{t("Key lifetime")}<select disabled={busy} value={days} onChange={e => setDays(Number(e.target.value))} className="ml-3 rounded border border-border p-2">
        {[30, 60, 90].map(value => <option key={value} value={value}>{t("{days} days", { days: value })}</option>)}
      </select></label>
      <p className="text-sm text-muted">{t("Applies only to new keys. Existing expiration dates do not change.")}</p>
      <button disabled={busy || !name.trim()} onClick={create} className="rounded bg-accent px-4 py-2 text-white disabled:opacity-50">{t("Create key for {days} days", { days })}</button>
      {token && <div role="status" className="space-y-2">
        <p>{t("Shown once. Store securely; never put keys in URLs, screenshots or GitHub.")}</p>
        <input aria-label={t("New service key")} type="password" readOnly value={token} className="w-full rounded border border-border p-2" />
        <button onClick={() => navigator.clipboard.writeText(token).catch(() => setNotice(t("Could not copy key. Use a secure HTTPS connection.")))}>{t("Copy")}</button>
        <button className="ml-4" onClick={() => setToken("")}>{t("Hide key")}</button>
      </div>}
    </section>
    <section className="space-y-3">{keys.map(key => <div key={key.id} className="rounded border border-border p-4">
      <strong>{key.name}</strong>
      <p className="text-sm">campaigns:read · {t("Expires: {date}", { date: new Date(key.expiresAt).toLocaleDateString(locale) })}</p>
      {key.revokedAt ? <span>{t("Revoked")}</span> : <button disabled={busy} onClick={() => revoke(key)} className="text-red-500">{t("Revoke key")}</button>}
    </div>)}</section>
    <p className="text-sm">REST endpoint · <code>/api/v1/campaigns</code></p></>}
  </div>;
}
