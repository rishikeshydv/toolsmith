"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { useState } from "react";
import { ToolEditor } from "@/components/tool-editor";
import { trpc } from "@/lib/trpc";

export default function ToolPage() {
  const { toolId } = useParams<{ toolId: string }>();
  const utils = trpc.useUtils();
  const tool = trpc.tool.get.useQuery({ toolId });
  const versions = trpc.tool.versions.useQuery({ toolId });
  const server = trpc.server.get.useQuery(
    { serverId: tool.data?.serverId ?? "" },
    { enabled: !!tool.data },
  );
  const workspaceId = server.data?.workspaceId ?? "";
  const secrets = trpc.secret.list.useQuery(
    { workspaceId },
    { enabled: workspaceId !== "" },
  );

  const refresh = () => {
    utils.tool.get.invalidate({ toolId });
    utils.tool.versions.invalidate({ toolId });
    utils.tool.list.invalidate();
  };
  const update = trpc.tool.update.useMutation({ onSuccess: refresh });
  const revert = trpc.tool.revert.useMutation({ onSuccess: refresh });
  const remove = trpc.tool.remove.useMutation({ onSuccess: refresh });
  const restore = trpc.tool.restore.useMutation({ onSuccess: refresh });
  const call = trpc.tool.invoke.useMutation();

  const [args, setArgs] = useState("{}");
  const [argsError, setArgsError] = useState("");

  function runCall() {
    let parsed: unknown;
    try {
      parsed = JSON.parse(args);
    } catch {
      return setArgsError(
        'The arguments must be valid JSON, like {"orderId": "ORD-1"}.',
      );
    }
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return setArgsError("The arguments must be a JSON object.");
    }
    setArgsError("");
    call.mutate({ toolId, arguments: parsed as Record<string, unknown> });
  }

  const result = call.data;
  let pretty = result?.body ?? "";
  try {
    pretty = JSON.stringify(JSON.parse(result?.body ?? ""), null, 2);
  } catch {
    /* not JSON: show it as it came */
  }

  return (
    <>
      <nav>
        {tool.data && (
          <Link href={`/servers/${tool.data.serverId}`}>← Server</Link>
        )}
      </nav>
      <h1>{tool.data?.definition.name ?? "Tool"}</h1>
      {tool.error && <p className="error">{tool.error.message}</p>}

      {tool.data?.removed && (
        <div className="card">
          <p>This tool is removed from its server.</p>
          <button type="button" onClick={() => restore.mutate({ toolId })}>
            Restore
          </button>
          {restore.error && <p className="error">{restore.error.message}</p>}
        </div>
      )}

      {tool.data && !tool.data.removed && (
        <>
          <p className="muted">
            Current version: v{tool.data.version}. Saving adds a new version;
            nothing is overwritten.
          </p>
          <ToolEditor
            key={tool.data.version}
            initial={tool.data.definition}
            secrets={secrets.data ?? []}
            submitLabel="Save as new version"
            busy={update.isPending}
            serverError={update.error?.message}
            onSubmit={(definition) => update.mutate({ toolId, definition })}
          />

          <h2>Try it</h2>
          <p className="muted">
            Calls the real upstream with the arguments below. Credentials come
            from the vault and are never shown.
          </p>
          <textarea
            style={{ minHeight: 80 }}
            value={args}
            onChange={(e) => setArgs(e.target.value)}
            aria-label="Call arguments (JSON)"
          />
          <button type="button" onClick={runCall} disabled={call.isPending}>
            {call.isPending ? "Calling…" : "Call tool"}
          </button>
          {argsError && <p className="error">{argsError}</p>}
          {call.error && <p className="error">{call.error.message}</p>}
          {result && (
            <div className="card" aria-label="Call result">
              <strong>
                {result.method} → {result.status}
              </strong>{" "}
              <span className="muted">{result.durationMs} ms</span>
              <div className="muted">{result.requestUrl}</div>
              {result.truncated && (
                <p className="error">
                  The response was longer than 1 MB and was cut.
                </p>
              )}
              <pre>{pretty}</pre>
              {result.python && (
                <>
                  <p className="muted">
                    Ran in the sandbox ({result.python.backend}). Printed
                    output:
                  </p>
                  {result.python.stdout ? (
                    <pre>{result.python.stdout}</pre>
                  ) : (
                    <p className="muted">(nothing)</p>
                  )}
                  {result.python.stderr && (
                    <pre className="error">{result.python.stderr}</pre>
                  )}
                </>
              )}
            </div>
          )}

          <h2>Remove</h2>
          <button type="button" onClick={() => remove.mutate({ toolId })}>
            Remove from this server
          </button>
          <span className="muted">
            {" "}
            It keeps its history and can be restored.
          </span>
          {remove.error && <p className="error">{remove.error.message}</p>}
        </>
      )}

      <h2>History</h2>
      {versions.data?.map((v) => (
        <div className="card" key={v.version}>
          <strong>v{v.version}</strong>{" "}
          <span className="muted">
            {new Date(v.createdAt).toLocaleString()}
          </span>
          {tool.data && v.version === tool.data.version && (
            <span className="badge">current</span>
          )}
          <div className="muted">{v.definition.description}</div>
          {tool.data &&
            !tool.data.removed &&
            v.version !== tool.data.version && (
              <button
                type="button"
                onClick={() => revert.mutate({ toolId, version: v.version })}
                aria-label={`Revert to version ${v.version}`}
              >
                Revert to this version
              </button>
            )}
        </div>
      ))}
      {revert.error && <p className="error">{revert.error.message}</p>}
    </>
  );
}
