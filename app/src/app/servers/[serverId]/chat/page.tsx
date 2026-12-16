"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { useEffect, useState } from "react";
import type { ChatReply, TraceEntry } from "@/server/chat/service";

interface Config {
  models: { id: string; label: string }[];
  configured: boolean;
}

interface Turn {
  user: string;
  reply?: string;
  stopReason?: string;
  toolsOmitted?: number;
  trace: TraceEntry[];
  error?: string;
}

const pretty = (value: unknown) => {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
};

function prettyBody(text: string) {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

function TraceView({ entry }: { entry: TraceEntry }) {
  return (
    <details
      className="card"
      aria-label={`Trace of call ${entry.seq}: ${entry.tool}`}
    >
      <summary>
        <strong>
          #{entry.seq} {entry.tool}
        </strong>{" "}
        <span className={entry.ok ? "muted" : "error"}>
          {entry.ok ? "ok" : "failed"} · {entry.durationMs} ms
          {entry.version ? ` · v${entry.version}` : ""}
        </span>
      </summary>
      <p className="muted">What the model asked for</p>
      <pre>{pretty(entry.input)}</pre>
      {entry.request && (
        <>
          <p className="muted">
            Request sent upstream (credentials removed): {entry.request.method}{" "}
            {entry.request.url}
          </p>
          <pre>
            {pretty({
              headers: entry.request.headers,
              body: entry.request.body,
            })}
          </pre>
        </>
      )}
      {entry.python && (
        <>
          <p className="muted">
            Python: {entry.python.file}::{entry.python.function} (isolation:{" "}
            {entry.python.backend})
          </p>
          {entry.python.stdout && <pre>{entry.python.stdout}</pre>}
          {entry.python.stderr && (
            <pre className="error">{entry.python.stderr}</pre>
          )}
        </>
      )}
      {entry.response && (
        <>
          <p className="muted">
            {entry.kind === "python"
              ? "Result"
              : entry.kind === "mcp"
                ? entry.response.status >= 400
                  ? "Result: the upstream reported an error"
                  : "Result"
                : `Response: HTTP ${entry.response.status}`}
            {entry.response.truncated ? " (cut)" : ""}
          </p>
          <pre>{prettyBody(entry.response.body)}</pre>
        </>
      )}
      {entry.error && (
        <p className="error">
          {entry.error.code}: {entry.error.message}
        </p>
      )}
    </details>
  );
}

export default function ChatPage() {
  const { serverId } = useParams<{ serverId: string }>();
  const [config, setConfig] = useState<Config | null>(null);
  const [model, setModel] = useState("");
  const [runId, setRunId] = useState<string | null>(null);
  const [turns, setTurns] = useState<Turn[]>([]);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    fetch("/api/v1/chat/config")
      .then((r) => r.json())
      .then((c: Config) => {
        setConfig(c);
        setModel((m) => m || c.models[0]?.id || "");
      })
      .catch(() => setConfig({ models: [], configured: false }));
  }, []);

  async function send() {
    const message = text.trim();
    if (!message || busy) return;
    setBusy(true);
    setText("");
    setTurns((t) => [...t, { user: message, trace: [] }]);
    try {
      const response = await fetch(`/api/v1/servers/${serverId}/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model, message, ...(runId ? { runId } : {}) }),
      });
      const json = await response.json();
      setTurns((t) => {
        const rest = t.slice(0, -1);
        const last = t[t.length - 1]!;
        return response.ok
          ? [
              ...rest,
              {
                ...last,
                reply: (json as ChatReply).reply,
                stopReason: (json as ChatReply).stopReason,
                toolsOmitted: (json as ChatReply).toolsOmitted,
                trace: (json as ChatReply).trace,
              },
            ]
          : [
              ...rest,
              { ...last, error: json.error?.message ?? "The request failed" },
            ];
      });
      if (response.ok) setRunId((json as ChatReply).runId);
    } catch {
      setTurns((t) => [
        ...t.slice(0, -1),
        { ...t[t.length - 1]!, error: "Could not reach the server" },
      ]);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <nav>
        <Link href={`/servers/${serverId}`}>← Server</Link>
      </nav>
      <h1>Try Chat</h1>
      <p className="muted">
        Chat with a model that can call this server&apos;s tools. Every call it
        makes is shown below the answer, with what it asked for, what was sent
        and what came back.
      </p>

      {config && !config.configured && (
        <p className="error">
          Try Chat is not set up on this server: set ANTHROPIC_API_KEY where the
          app runs, then reload.
        </p>
      )}

      <div className="row">
        <label className="inline">
          Model
          <select
            value={model}
            disabled={runId !== null}
            onChange={(e) => setModel(e.target.value)}
            aria-label="Model"
          >
            {config?.models.map((m) => (
              <option key={m.id} value={m.id}>
                {m.label}
              </option>
            ))}
          </select>
        </label>
        {runId && (
          <button
            type="button"
            onClick={() => {
              setRunId(null);
              setTurns([]);
            }}
          >
            New chat
          </button>
        )}
        {runId && (
          <span className="muted">
            A chat stays on the model it started with.
          </span>
        )}
      </div>

      {turns.map((turn, i) => (
        <div key={i} aria-label={`Message ${i + 1}`}>
          <div className="card">
            <strong>You:</strong> {turn.user}
          </div>
          {turn.trace.map((entry) => (
            <TraceView key={entry.seq} entry={entry} />
          ))}
          {turn.reply !== undefined && (
            <div className="card" aria-label="Model answer">
              <strong>Model:</strong> {turn.reply}
              {turn.stopReason && turn.stopReason !== "end_turn" && (
                <div className="muted">Stopped: {turn.stopReason}</div>
              )}
            </div>
          )}
          {turn.toolsOmitted ? (
            <p className="muted">
              {turn.toolsOmitted} tool
              {turn.toolsOmitted === 1 ? " was" : "s were"} not offered to the
              model (the limit is 128 per chat).
            </p>
          ) : null}
          {turn.error && <p className="error">{turn.error}</p>}
          {turn.reply === undefined && !turn.error && (
            <p className="muted">Working…</p>
          )}
        </div>
      ))}

      <textarea
        style={{ minHeight: 80 }}
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder="Ask the model to do something with these tools"
        aria-label="Message"
      />
      <button
        type="button"
        onClick={send}
        disabled={busy || !text.trim() || !model}
      >
        {busy ? "Working…" : "Send"}
      </button>
    </>
  );
}
