"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { useEffect, useState } from "react";
import { trpc } from "@/lib/trpc";

export default function ToolPage() {
  const { toolId } = useParams<{ toolId: string }>();
  const utils = trpc.useUtils();
  const tool = trpc.tool.get.useQuery({ toolId });
  const versions = trpc.tool.versions.useQuery({ toolId });
  const update = trpc.tool.update.useMutation({
    onSuccess: () => {
      utils.tool.get.invalidate({ toolId });
      utils.tool.versions.invalidate({ toolId });
    },
  });
  const [text, setText] = useState("");
  const [jsonError, setJsonError] = useState("");

  useEffect(() => {
    if (tool.data) setText(JSON.stringify(tool.data.definition, null, 2));
  }, [tool.data]);

  function save() {
    let definition: unknown;
    try {
      definition = JSON.parse(text);
    } catch {
      return setJsonError("That is not valid JSON.");
    }
    setJsonError("");
    update.mutate({ toolId, definition });
  }

  return (
    <>
      <nav>
        {tool.data && (
          <Link href={`/servers/${tool.data.serverId}`}>← Server</Link>
        )}
      </nav>
      <h1>{tool.data?.definition.name ?? "Tool"}</h1>
      {tool.data && (
        <p className="muted">Current version: v{tool.data.version}</p>
      )}
      {tool.error && <p className="error">{tool.error.message}</p>}

      <textarea value={text} onChange={(e) => setText(e.target.value)} />
      <button onClick={save}>Save as new version</button>
      {jsonError && <p className="error">{jsonError}</p>}
      {update.error && <p className="error">{update.error.message}</p>}

      <h2>History</h2>
      {versions.data?.map((v) => (
        <div className="card" key={v.version}>
          <strong>v{v.version}</strong>{" "}
          <span className="muted">
            {new Date(v.createdAt).toLocaleString()}
          </span>
          <div className="muted">{v.definition.description}</div>
        </div>
      ))}
    </>
  );
}
