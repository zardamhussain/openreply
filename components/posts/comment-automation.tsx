"use client";

import { useState } from "react";
import { DEFAULT_THANK_YOU, type CampaignPlatform, type PendingCampaignInput } from "@/lib/campaigns/config";

type Props = {
  platform: CampaignPlatform;
  value: PendingCampaignInput | null;
  onChange: (config: PendingCampaignInput | null) => void;
};
type CampaignOption = { id: string; name: string; config: PendingCampaignInput | null };
const inputClass = "mt-1 block w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-foreground";

export function CommentAutomation({ platform, value, onChange }: Props) {
  const [options, setOptions] = useState<CampaignOption[] | null>(null);
  const [after, setAfter] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [copying, setCopying] = useState(false);
  const instagram = platform === "INSTAGRAM";

  async function loadCampaigns(nextPage = false) {
    setCopying(true);
    if (!nextPage && options) return;
    setLoading(true);
    setError("");
    try {
      const params = new URLSearchParams({ view: "configuration", platform });
      if (nextPage && after) params.set("after", after);
      const response = await fetch(`/api/automations?${params}`, { cache: "no-store" });
      if (!response.ok) throw new Error();
      const result = await response.json();
      setOptions(previous => [...(nextPage ? previous ?? [] : []), ...result.data]);
      setAfter(result.after);
    } catch {
      setError("Campaigns could not be loaded. Try again.");
    } finally {
      setLoading(false);
    }
  }

  function update(changes: Partial<PendingCampaignInput>) {
    if (value) onChange({ ...value, ...changes });
  }
  function textField(key: keyof PendingCampaignInput, title: string, multiline = false) {
    const props = {
      className: inputClass, value: String(value?.[key] ?? ""),
      onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => update({ [key]: event.target.value }),
    };
    return <label className="block text-sm">{title}{multiline ? <textarea {...props} rows={3}/> : <input {...props}/>}</label>;
  }
  function toggle(key: keyof PendingCampaignInput, title: string) {
    return <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={Boolean(value?.[key])}
      onChange={event => update({ [key]: event.target.checked })}/>{title}</label>;
  }

  return <div className="space-y-3">
    <label className="flex items-center gap-2 text-sm font-medium"><input type="checkbox" checked={Boolean(value)}
      onChange={event => onChange(event.target.checked ? {
        version: 1, name: "", dmMessage: "", keywords: [], wholeWordMatch: true,
      } : null)}/>Enable comment automation</label>
    {value && <>
      <button type="button" className="text-sm text-accent" disabled={loading} onClick={() => void loadCampaigns()}>
        {loading ? "Loading campaigns…" : "Copy settings from a campaign"}
      </button>
      {error && <p role="alert">{error}</p>}
      {copying && options && <label className="block text-sm">Existing campaign<select className={inputClass} defaultValue="" onChange={event => {
        const source = options.find(row => row.id === event.target.value);
        if (!source?.config) return;
        onChange(source.config);
        setCopying(false);
        setError("");
      }}><option value="">Select a campaign</option>
        {options.map(row => <option disabled={!row.config} key={row.id} value={row.id}>{row.name}</option>)}
      </select></label>}
      {copying && after && <button type="button" disabled={loading} className="text-sm text-accent" onClick={() => void loadCampaigns(true)}>Load more campaigns</button>}
      {textField("name", "Campaign name")}
      {toggle("matchAnyWord", "Trigger on any eligible comment")}
      {!value.matchAnyWord && <>
        <label className="block text-sm">Keywords, separated by commas<input className={inputClass} value={(value.keywords ?? []).join(",")}
          onChange={event => update({ keywords: event.target.value.split(",") })}
          onBlur={() => update({ keywords: value.keywords?.map(word => word.trim()).filter(Boolean) })}/></label>
        {toggle("wholeWordMatch", "Match whole words")}
      </>}
      {textField("dmMessage", instagram ? "Private DM message" : "Public reply", true)}
      {textField("trackedDestinationUrl", "Tracked link (optional)")}
      <label className="block text-sm">UTM campaign (optional)<input className={inputClass}
        value={String(value.utmCampaign ?? "")}
        placeholder="christmas_bad_santa"
        onChange={event => update({ utmCampaign: event.target.value.toLowerCase().replace(/\s+/g, "_") })}/></label>
      <label className="block text-sm">UTM content (optional)<input className={inputClass}
        value={String(value.utmContent ?? "")}
        placeholder="content_version"
        onChange={event => update({ utmContent: event.target.value.toLowerCase().replace(/\s+/g, "_") })}/></label>
      {instagram && <>
        {textField("linkButtonLabel", "Link button label")}
        {textField("secondaryDestinationUrl", "Second link (optional)")}
        {value.secondaryDestinationUrl && textField("secondaryButtonLabel", "Second button label")}
        {toggle("publicReplyEnabled", "Reply publicly to the comment")}
        {value.publicReplyEnabled && <label className="block text-sm">Public replies, one variation per line
          <textarea className={inputClass} rows={3} value={(value.publicReplyMessages ?? []).join("\n")}
            onChange={event => update({ publicReplyMessage: null, publicReplyMessages: event.target.value.split("\n") })}/></label>}
        {toggle("openingDmEnabled", "Send an opening DM")}
        {value.openingDmEnabled && <>{textField("openingDmMessage", "Opening DM message", true)}{textField("openingDmButtonLabel", "Opening button label")}</>}
        {toggle("requireFollow", "Ask the commenter to follow")}
        {value.requireFollow && <>{textField("followPromptMessage", "Follow prompt", true)}{textField("followPromptButtonLabel", "Follow confirmation button")}</>}
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={Boolean(value.followUpEnabled)}
          onChange={event => update({ followUpEnabled: event.target.checked, followUpMessage: value.followUpMessage?.trim() || DEFAULT_THANK_YOU })}/>Send a follow-up</label>
        {value.followUpEnabled && <>{textField("followUpMessage", "Follow-up message", true)}
          <p className="text-xs text-muted">For comment triggers, the delay starts after the recipient taps the DM button and receives your main message.</p>
          <label className="block text-sm">Minutes before follow-up<input type="number" min={0} max={1439} className={inputClass}
            value={value.followUpDelayMinutes ?? 0} onChange={event => update({ followUpDelayMinutes: Number(event.target.value) })}/></label>
        </>}
        {toggle("dmTriggerEnabled", "Also respond to matching incoming DMs")}
      </>}
    </>}
  </div>;
}
