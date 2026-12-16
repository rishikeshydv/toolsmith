"use client";

import { useState } from "react";

interface RefreshReport {
  added: string[];
  changed: string[];
  removed: string[];
  unchanged: number;
  waiting: number;
  skipped: { item: string; reason: string }[];
  warnings: string[];
}

/**
 * One line per upstream MCP server the tools came from, with a Refresh button.
 * Refresh only proposes: new and changed tools wait to be accepted.
 */
export function UpstreamRefresh({
  serverId,
  urls,
  onDone,
}: {
  serverId: string;
  urls: string[];
  onDone: () => void;
}) {
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [reports, setReports] = useState<Record<string, RefreshReport>>({});
  if (urls.length === 0) return null;

  async function refresh(url: string) {
    setBusy(url);
    setError("");
    try {
      const response = await fetch(
        `/api/v1/servers/${serverId}/imports/mcp/refresh`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ url }),
        },
      );
      const json = await response.json();
      if (!response.ok)
        throw new Error(json.error?.message ?? "Refresh failed");
      setReports((all) => ({ ...all, [url]: json as RefreshReport }));
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Refresh failed");
    } finally {
      setBusy("");
    }
  }

  return (
    <section>
      <h2>MCP servers</h2>
      <p className="muted">
        Refresh compares each server&apos;s current tools with the ones saved
        here. New and changed tools wait for your decision; nothing else
        changes.
      </p>
      {urls.map((url) => {
        const r = reports[url];
        return (
          <div className="card" key={url}>
            <code>{url}</code>{" "}
            <button
              type="button"
              onClick={() => refresh(url)}
              disabled={busy !== ""}
            >
              {busy === url ? "Refreshing…" : "Refresh"}
            </button>
            {r && (
              <p className="muted">
                {r.added.length} new, {r.changed.length} changed,{" "}
                {r.removed.length} no longer offered, {r.unchanged} unchanged
                {r.waiting > 0 ? `, ${r.waiting} still waiting` : ""}.
                {r.removed.length > 0 &&
                  ` Dropped upstream: ${r.removed.join(", ")} (kept; calls will fail).`}
              </p>
            )}
          </div>
        );
      })}
      {error && <p className="error">{error}</p>}
    </section>
  );
}
