"use client";

import { useState, type ChangeEvent } from "react";
import type { ImportReport } from "@/server/importers/report";

type Kind = "openapi" | "python" | "python-repo" | "mcp" | "text";

interface ApiError {
  message: string;
  issues: { path: string; message: string }[];
}

async function send(serverId: string, kind: Kind, body: unknown) {
  const response = await fetch(`/api/v1/servers/${serverId}/imports/${kind}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = await response.json();
  if (!response.ok) throw json.error as ApiError;
  return json as ImportReport;
}

export function ImportPanel({
  serverId,
  onImported,
  secrets = [],
}: {
  serverId: string;
  onImported: () => void;
  /** Names of the workspace's vault secrets, for an MCP server that needs one. */
  secrets?: { name: string }[];
}) {
  const [kind, setKind] = useState<Kind>("openapi");
  const [spec, setSpec] = useState("");
  const [pyFiles, setPyFiles] = useState<{ path: string; content: string }[]>(
    [],
  );
  const [repoUrl, setRepoUrl] = useState("");
  const [repoPath, setRepoPath] = useState("");
  const [mcpUrl, setMcpUrl] = useState("");
  const [mcpSecret, setMcpSecret] = useState("");
  const [pasted, setPasted] = useState("");
  const [listing, setListing] = useState<
    | {
        name: string;
        description: string;
        importable: boolean;
        reason?: string;
        taken: boolean;
      }[]
    | null
  >(null);
  const [ticked, setTicked] = useState<Set<string>>(new Set());
  // A list of tools belongs to the address and credential it was read with.
  const forgetListing = () => {
    setListing(null);
    setTicked(new Set());
  };
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  const [report, setReport] = useState<ImportReport | null>(null);

  async function readSpec(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (file) setSpec(await file.text());
  }

  async function readPython(e: ChangeEvent<HTMLInputElement>) {
    const chosen = Array.from(e.target.files ?? []);
    setPyFiles(
      await Promise.all(
        chosen.map(async (f) => ({ path: f.name, content: await f.text() })),
      ),
    );
  }

  async function listMcp() {
    setBusy(true);
    setError(null);
    setReport(null);
    try {
      const response = await fetch(
        `/api/v1/servers/${serverId}/imports/mcp/list`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            url: mcpUrl,
            ...(mcpSecret ? { secret: mcpSecret } : {}),
          }),
        },
      );
      const json = await response.json();
      if (!response.ok) throw json.error as ApiError;
      const tools = json.tools as NonNullable<typeof listing>;
      setListing(tools);
      setTicked(
        new Set(
          tools.filter((t) => t.importable && !t.taken).map((t) => t.name),
        ),
      );
    } catch (e) {
      setError(
        e && typeof e === "object" && "message" in e
          ? (e as ApiError)
          : { message: "Could not list the tools", issues: [] },
      );
    } finally {
      setBusy(false);
    }
  }

  async function run() {
    setBusy(true);
    setError(null);
    setReport(null);
    try {
      const body =
        kind === "openapi"
          ? { content: spec }
          : kind === "python"
            ? { files: pyFiles }
            : kind === "text"
              ? { text: pasted }
              : kind === "mcp"
                ? {
                    url: mcpUrl,
                    ...(mcpSecret ? { secret: mcpSecret } : {}),
                    ...(listing ? { tools: [...ticked] } : {}),
                  }
                : { url: repoUrl, path: repoPath };
      setReport(await send(serverId, kind, body));
      onImported();
    } catch (e) {
      setError(
        e && typeof e === "object" && "message" in e
          ? (e as ApiError)
          : { message: "Import failed", issues: [] },
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <h2>Import tools</h2>
      <p className="muted">
        Imports are all-or-nothing: if anything is invalid, nothing is saved.
      </p>
      <select
        value={kind}
        onChange={(e) => {
          setKind(e.target.value as Kind);
          forgetListing();
        }}
      >
        <option value="openapi">OpenAPI spec (JSON or YAML)</option>
        <option value="python">Python files</option>
        <option value="python-repo">Public GitHub repository</option>
        <option value="mcp">MCP server (Streamable HTTP address)</option>
        <option value="text">Describe an endpoint (paste curl or docs)</option>
      </select>

      {kind === "openapi" && (
        <>
          <input type="file" accept=".json,.yaml,.yml" onChange={readSpec} />
          <textarea
            placeholder="…or paste the spec here"
            value={spec}
            onChange={(e) => setSpec(e.target.value)}
          />
        </>
      )}
      {kind === "python" && (
        <>
          <input type="file" accept=".py" multiple onChange={readPython} />
          <p className="muted">{pyFiles.length} file(s) chosen</p>
        </>
      )}
      {kind === "python-repo" && (
        <form onSubmit={(e) => e.preventDefault()}>
          <input
            placeholder="https://github.com/owner/repo"
            value={repoUrl}
            onChange={(e) => setRepoUrl(e.target.value)}
          />
          <input
            placeholder="Folder inside the repo (optional), e.g. src/"
            value={repoPath}
            onChange={(e) => setRepoPath(e.target.value)}
          />
        </form>
      )}
      {kind === "text" && (
        <>
          <textarea
            placeholder="Paste a curl example or a section of the API documentation"
            value={pasted}
            onChange={(e) => setPasted(e.target.value)}
            aria-label="Text describing one endpoint"
          />
          <p className="muted">
            A model drafts one REST tool from the text. It waits as a suggested
            tool until you accept it. Needs &quot;Suggest tools&quot; turned on
            for the workspace; text that looks like it holds a credential is
            never sent.
          </p>
        </>
      )}
      {kind === "mcp" && (
        <form onSubmit={(e) => e.preventDefault()}>
          <input
            placeholder="https://host/mcp"
            value={mcpUrl}
            onChange={(e) => {
              setMcpUrl(e.target.value);
              forgetListing();
            }}
            aria-label="MCP server address"
          />
          <label>
            Credential:{" "}
            <select
              value={mcpSecret}
              onChange={(e) => {
                setMcpSecret(e.target.value);
                forgetListing();
              }}
              aria-label="Credential for the MCP server"
            >
              <option value="">None</option>
              {secrets.map((secret) => (
                <option key={secret.name} value={secret.name}>
                  {secret.name}
                </option>
              ))}
            </select>
          </label>
          <p className="muted">
            Toolsmith lists the server&apos;s tools and imports them all. Calls
            are forwarded to that server; its code is not hosted here.
          </p>
        </form>
      )}
      {kind === "mcp" && (
        <>
          <button type="button" onClick={listMcp} disabled={busy || !mcpUrl}>
            List tools
          </button>
          {listing && (
            <div className="card">
              <p className="muted">
                {ticked.size} of {listing.length} tool(s) ticked. A tool whose
                name is already on this server is skipped.
              </p>
              {listing.map((t) => (
                <label key={t.name} style={{ display: "block" }}>
                  <input
                    type="checkbox"
                    checked={ticked.has(t.name)}
                    disabled={!t.importable}
                    onChange={(e) => {
                      const next = new Set(ticked);
                      if (e.target.checked) next.add(t.name);
                      else next.delete(t.name);
                      setTicked(next);
                    }}
                  />{" "}
                  <strong>{t.name}</strong>
                  {t.taken && (
                    <span className="muted"> (name already used)</span>
                  )}
                  {!t.importable && (
                    <span className="muted"> (cannot import: {t.reason})</span>
                  )}
                  <span className="muted"> {t.description}</span>
                </label>
              ))}
            </div>
          )}
        </>
      )}
      <button onClick={run} disabled={busy}>
        {busy
          ? "Working…"
          : kind === "mcp" && listing
            ? "Import ticked tools"
            : "Import"}
      </button>

      {error && (
        <div className="error">
          <p>{error.message}</p>
          {error.issues.map((i, n) => (
            <div key={n}>
              {i.path}: {i.message}
            </div>
          ))}
        </div>
      )}

      {report && (
        <div className="card">
          <strong>
            {report.created.length} tool(s) created, {report.skipped.length}{" "}
            skipped
          </strong>
          {report.created.length > 0 && (
            <div className="muted">
              Created: {report.created.map((c) => c.name).join(", ")}
            </div>
          )}
          {report.skipped.map((s, n) => (
            <div key={n}>
              <code>{s.item}</code> <span className="muted">{s.reason}</span>
            </div>
          ))}
          {report.warnings.map((w, n) => (
            <div key={n} className="muted">
              Note: {w}
            </div>
          ))}
        </div>
      )}
    </>
  );
}
