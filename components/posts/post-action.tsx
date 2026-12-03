"use client";
import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { button } from "./post-elements";
export default function PostAction({
  id,
  targetId,
  revision,
  action,
  children,
}: {
  id: string;
  targetId?: string;
  revision: number;
  action: string;
  children: React.ReactNode;
}) {
  const router = useRouter(),
    key = useRef(""),
    lock = useRef(false);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  async function submit() {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError("");
    key.current ||= crypto.randomUUID();
    try {
      const res = await fetch("/api/posts/" + id, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action,
          targetId,
          revision,
          idempotencyKey: key.current,
        }),
      });
      const result = await res.json();
      if (!res.ok) throw new Error(result.error);
      if (action === "duplicate")
        router.push("/posts/new?edit=" + result.data.id);
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Request failed.");
    } finally {
      setBusy(false);
      lock.current = false;
    }
  }
  return (
    <span>
      <button disabled={busy} onClick={submit} className={button}>
        {busy ? "Saving…" : children}
      </button>
      {error && (
        <span role="alert" className="block text-warning">
          {error}
        </span>
      )}
    </span>
  );
}
