"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { useState } from "react";
import { trpc } from "@/lib/trpc";
import { ImportPanel } from "./import-panel";

const TEMPLATE = JSON.stringify(
  {
    name: "get_pet",
    description: "Fetch one pet by its id.",
    inputSchema: {
      type: "object",
      properties: { petId: { type: "integer" } },
      required: ["petId"],
    },
    executionType: "rest",
    authRef: null,
  },
  null,
  2,
);

export default function ServerPage() {
  const { serverId } = useParams<{ serverId: string }>();
  const utils = trpc.useUtils();
  const server = trpc.server.get.useQuery({ serverId });
  const tools = trpc.tool.list.useQuery({ serverId });
  const create = trpc.tool.create.useMutation({
    onSuccess: () => utils.tool.list.invalidate({ serverId }),
  });
  const [text, setText] = useState(TEMPLATE);
  const [jsonError, setJsonError] = useState("");

  function submit() {
    let definition: unknown;
    try {
      definition = JSON.parse(text);
    } catch {
      return setJsonError("That is not valid JSON.");
    }
    setJsonError("");
    create.mutate({ serverId, definition });
  }

  return (
    <>
      <nav>
        <Link href="/dashboard">← Workspaces</Link>
      </nav>
      <h1>{server.data?.name ?? "Server"}</h1>

      <h2>Tools</h2>
      {tools.data?.length === 0 && <p className="muted">No tools yet.</p>}
      {tools.data?.map((t) => (
        <div className="card" key={t.id}>
          <Link href={`/tools/${t.id}`}>{t.definition.name}</Link>{" "}
          <span className="muted">
            v{t.version} · {t.definition.executionType}
          </span>
          <div className="muted">{t.definition.description}</div>
        </div>
      ))}

      <ImportPanel
        serverId={serverId}
        onImported={() => utils.tool.list.invalidate({ serverId })}
      />

      <h2>Add a tool</h2>
      <textarea value={text} onChange={(e) => setText(e.target.value)} />
      <button onClick={submit}>Create tool</button>
      {jsonError && <p className="error">{jsonError}</p>}
      {create.error && <p className="error">{create.error.message}</p>}
    </>
  );
}
