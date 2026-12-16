"use client";

import { SecurityScorePanel } from "@/components/security-score-panel";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useState } from "react";
import { ToolEditor } from "@/components/tool-editor";
import { lintTool } from "@/shared/tool-lint";
import { trpc } from "@/lib/trpc";
import { ImportPanel } from "./import-panel";
import { UpstreamRefresh } from "./upstream-refresh";

const DRAG_TYPE = "application/x-toolsmith-tool";

export default function ServerPage() {
  const { serverId } = useParams<{ serverId: string }>();
  const utils = trpc.useUtils();
  const server = trpc.server.get.useQuery({ serverId });
  const workspaceId = server.data?.workspaceId ?? "";
  const tools = trpc.tool.list.useQuery({ serverId });
  const removed = trpc.tool.removed.useQuery({ serverId });
  const library = trpc.library.list.useQuery(
    { workspaceId },
    { enabled: workspaceId !== "" },
  );
  const secrets = trpc.secret.list.useQuery(
    { workspaceId },
    { enabled: workspaceId !== "" },
  );

  const refresh = () => {
    utils.tool.list.invalidate({ serverId });
    utils.tool.removed.invalidate({ serverId });
    utils.library.list.invalidate();
  };
  const create = trpc.tool.create.useMutation({ onSuccess: refresh });
  const remove = trpc.tool.remove.useMutation({ onSuccess: refresh });
  const restore = trpc.tool.restore.useMutation({ onSuccess: refresh });
  const accept = trpc.tool.accept.useMutation({ onSuccess: refresh });
  const reject = trpc.tool.reject.useMutation({ onSuccess: refresh });
  const acceptAll = trpc.tool.acceptAll.useMutation({ onSuccess: refresh });
  const copy = trpc.tool.copy.useMutation({ onSuccess: refresh });

  const [over, setOver] = useState(false);
  const [rename, setRename] = useState<{
    fromToolId: string;
    name: string;
  } | null>(null);
  const [showNew, setShowNew] = useState(false);

  function copyFromLibrary(fromToolId: string, name?: string) {
    copy.mutate(
      { serverId, fromToolId, name },
      {
        onSuccess: () => setRename(null),
        onError: (e) => {
          // A name clash can be fixed on the spot by choosing another name.
          if (e.data?.code === "CONFLICT") {
            const original =
              library.data?.find((l) => l.tool.id === fromToolId)?.tool
                .definition.name ?? "tool";
            setRename({ fromToolId, name: `${original}_copy` });
          }
        },
      },
    );
  }

  const here = new Set((tools.data ?? []).map((t) => t.id));
  const libraryTools = (library.data ?? []).filter(
    (l) => l.server.id !== serverId && !here.has(l.tool.id),
  );

  return (
    <>
      <nav>
        <Link href="/dashboard">← Workspaces</Link>
        {workspaceId && (
          <Link href={`/workspaces/${workspaceId}/secrets`}>Secrets</Link>
        )}
        <Link href={`/servers/${serverId}/chat`}>Try Chat</Link>
        <Link href={`/servers/${serverId}/publish`}>Publish</Link>
        <a href={`/api/v1/servers/${serverId}/export`} download>
          Export (Node.js project)
        </a>
      </nav>
      <h1>{server.data?.name ?? "Server"}</h1>
      <SecurityScorePanel
        serverId={serverId}
        refreshKey={(tools.data ?? [])
          .map((t) => `${t.id}:${t.version}`)
          .join(",")}
      />

      <div className="columns">
        <section>
          <h2>Tools on this server</h2>
          <div
            className={`dropzone${over ? " over" : ""}`}
            aria-label="Tools on this server (drop zone)"
            onDragOver={(e) => {
              e.preventDefault();
              setOver(true);
            }}
            onDragLeave={() => setOver(false)}
            onDrop={(e) => {
              e.preventDefault();
              setOver(false);
              const id = e.dataTransfer.getData(DRAG_TYPE);
              if (id) copyFromLibrary(id);
            }}
          >
            {(tools.data ?? []).some(
              (t) => t.suggestion || t.pendingUpdate,
            ) && (
              <div className="card">
                <p>
                  Suggested tools wait for your decision and cannot be published
                  until you accept or reject each one.
                </p>
                <button
                  type="button"
                  onClick={() => acceptAll.mutate({ serverId })}
                  disabled={acceptAll.isPending}
                >
                  Accept all
                </button>{" "}
                <span className="muted">
                  Suggestions made from private functions are left out; accept
                  those one at a time.
                </span>
                {acceptAll.data && (
                  <p className="muted">
                    Accepted {acceptAll.data.accepted};{" "}
                    {acceptAll.data.remaining} still waiting.
                  </p>
                )}
                {acceptAll.error && (
                  <p className="error">{acceptAll.error.message}</p>
                )}
              </div>
            )}
            {tools.data?.length === 0 && (
              <p className="muted">
                No tools yet. Drag one in from the library, import some, or add
                one below.
              </p>
            )}
            {tools.data?.map((t) => {
              const tips = lintTool(t.definition).length;
              return (
                <div className="card" key={t.id}>
                  <Link href={`/tools/${t.id}`}>{t.definition.name}</Link>{" "}
                  <span className="muted">
                    v{t.version} · {t.definition.executionType}
                  </span>
                  {tips > 0 && (
                    <span
                      className="badge"
                      title="Open the tool to see the tips"
                    >
                      {" "}
                      {tips} tip{tips === 1 ? "" : "s"}
                    </span>
                  )}
                  {t.suggestion && (
                    <span
                      className="badge"
                      title="Suggested by a model; it cannot be published until it is accepted"
                    >
                      {" "}
                      Suggested
                    </span>
                  )}
                  <div className="muted">{t.definition.description}</div>
                  {t.pendingUpdate && (
                    <div className="muted">
                      The upstream changed this tool. Proposed description:{" "}
                      {t.pendingUpdate.definition.description}
                    </div>
                  )}
                  {t.suggestion?.note && (
                    <div className="muted">Risk note: {t.suggestion.note}</div>
                  )}
                  <div className="row">
                    {t.pendingUpdate && (
                      <>
                        <button
                          type="button"
                          onClick={() => accept.mutate({ toolId: t.id })}
                          aria-label={`Accept the update to ${t.definition.name}`}
                        >
                          Accept update
                        </button>
                        <button
                          type="button"
                          onClick={() => reject.mutate({ toolId: t.id })}
                          aria-label={`Reject the update to ${t.definition.name}`}
                        >
                          Reject update
                        </button>
                      </>
                    )}
                    {t.suggestion && (
                      <>
                        <button
                          type="button"
                          onClick={() => accept.mutate({ toolId: t.id })}
                          aria-label={`Accept ${t.definition.name}`}
                        >
                          Accept
                        </button>
                        <button
                          type="button"
                          onClick={() => reject.mutate({ toolId: t.id })}
                          aria-label={`Reject ${t.definition.name}`}
                        >
                          Reject
                        </button>
                      </>
                    )}
                    <Link href={`/tools/${t.id}`}>Edit</Link>
                    <button
                      type="button"
                      onClick={() => remove.mutate({ toolId: t.id })}
                      aria-label={`Remove ${t.definition.name}`}
                    >
                      Remove
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
          {copy.error && !rename && (
            <p className="error">{copy.error.message}</p>
          )}
          {rename && (
            <div className="card">
              <p className="error">
                A tool with that name is already on this server. Pick another
                name for the copy:
              </p>
              <div className="row">
                <input
                  value={rename.name}
                  onChange={(e) =>
                    setRename({ ...rename, name: e.target.value })
                  }
                  aria-label="Name for the copy"
                />
                <button
                  type="button"
                  onClick={() =>
                    copyFromLibrary(rename.fromToolId, rename.name)
                  }
                >
                  Copy with this name
                </button>
                <button type="button" onClick={() => setRename(null)}>
                  Cancel
                </button>
              </div>
              {copy.error && <p className="error">{copy.error.message}</p>}
            </div>
          )}
          {remove.error && <p className="error">{remove.error.message}</p>}
          {accept.error && <p className="error">{accept.error.message}</p>}
          {reject.error && <p className="error">{reject.error.message}</p>}
        </section>

        <section>
          <h2>Library</h2>
          <p className="muted">
            Tools from your other servers. Drag one onto this server, or press
            Add. It is copied; the original stays as it is.
          </p>
          {libraryTools.length === 0 && (
            <p className="muted">Nothing here yet.</p>
          )}
          {libraryTools.map((l) => (
            <div
              className="card draggable"
              key={l.tool.id}
              draggable
              onDragStart={(e) => e.dataTransfer.setData(DRAG_TYPE, l.tool.id)}
              aria-label={`Library tool ${l.tool.definition.name}`}
            >
              <strong>{l.tool.definition.name}</strong>{" "}
              <span className="muted">from {l.server.name}</span>
              <div className="muted">{l.tool.definition.description}</div>
              <button
                type="button"
                onClick={() => copyFromLibrary(l.tool.id)}
                aria-label={`Add ${l.tool.definition.name}`}
              >
                Add
              </button>
            </div>
          ))}
        </section>
      </div>

      <h2>
        <button
          type="button"
          onClick={() => setShowNew((v) => !v)}
          aria-expanded={showNew}
        >
          {showNew ? "Hide" : "New tool"}
        </button>
      </h2>
      {showNew && (
        <ToolEditor
          initial={null}
          secrets={secrets.data ?? []}
          submitLabel="Create tool"
          busy={create.isPending}
          serverError={create.error?.message}
          onSubmit={(definition) =>
            create.mutate(
              { serverId, definition },
              { onSuccess: () => setShowNew(false) },
            )
          }
        />
      )}

      {removed.data && removed.data.length > 0 && (
        <>
          <h2>Removed tools</h2>
          {removed.data.map((t) => (
            <div className="card" key={t.id}>
              <strong>{t.definition.name}</strong>{" "}
              <span className="muted">v{t.version}</span>
              <div className="row">
                <button
                  type="button"
                  onClick={() => restore.mutate({ toolId: t.id })}
                  aria-label={`Restore ${t.definition.name}`}
                >
                  Restore
                </button>
              </div>
            </div>
          ))}
          {restore.error && <p className="error">{restore.error.message}</p>}
        </>
      )}

      <UpstreamRefresh
        serverId={serverId}
        urls={[
          ...new Set(
            (tools.data ?? []).flatMap((t) =>
              t.definition.source?.kind === "mcp"
                ? [t.definition.source.upstreamUrl]
                : [],
            ),
          ),
        ]}
        onDone={refresh}
      />
      <ImportPanel
        serverId={serverId}
        onImported={refresh}
        secrets={secrets.data ?? []}
      />
    </>
  );
}
