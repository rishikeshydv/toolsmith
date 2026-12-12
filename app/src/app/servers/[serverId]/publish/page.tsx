"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useState } from "react";

interface Versions {
  live: number | null;
  endpoint: string;
  versions: {
    version: number;
    createdAt: string;
    toolCount: number;
    live: boolean;
  }[];
}

interface AccessKey {
  id: string;
  name: string;
  prefix: string;
  createdAt: string;
  revokedAt: string | null;
  lastUsedAt: string | null;
}

interface ApiError {
  error?: { message?: string };
}

async function api<T>(
  path: string,
  method = "GET",
  body?: unknown,
): Promise<T> {
  const response = await fetch(`/api/v1${path}`, {
    method,
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = (await response.json()) as T & ApiError;
  if (!response.ok) {
    throw new Error(
      json.error?.message ?? `request failed (${response.status})`,
    );
  }
  return json;
}

export default function PublishPage() {
  const { serverId } = useParams<{ serverId: string }>();
  const [versions, setVersions] = useState<Versions | null>(null);
  const [keys, setKeys] = useState<AccessKey[]>([]);
  const [requirements, setRequirements] = useState("");
  const [keyName, setKeyName] = useState("");
  const [newKey, setNewKey] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const [v, k, s] = await Promise.all([
        api<Versions>(`/servers/${serverId}/versions`),
        api<AccessKey[]>(`/servers/${serverId}/access-keys`),
        api<{ requirements?: string[] }>(`/servers/${serverId}`),
      ]);
      setVersions(v);
      setKeys(k);
      setRequirements((s.requirements ?? []).join("\n"));
    } catch (e) {
      setError(e instanceof Error ? e.message : "could not load");
    }
  }, [serverId]);

  useEffect(() => {
    void load();
  }, [load]);

  async function act(label: string, run: () => Promise<unknown>) {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      await run();
      setMessage(label);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "that did not work");
    } finally {
      setBusy(false);
    }
  }

  const endpoint = versions?.endpoint ?? "";
  const config = JSON.stringify(
    {
      mcpServers: {
        toolsmith: {
          type: "http",
          url: endpoint,
          headers: { Authorization: "Bearer <your access key>" },
        },
      },
    },
    null,
    2,
  );

  return (
    <>
      <nav>
        <Link href={`/servers/${serverId}`}>← Server</Link>
        <Link href={`/servers/${serverId}/chat`}>Try Chat</Link>
      </nav>
      <h1>Publish</h1>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {message && <p role="status">{message}</p>}

      <section>
        <h2>Endpoint</h2>
        {versions?.live ? (
          <>
            <p>
              Live: <strong>version {versions.live}</strong>. Agents connect to:
            </p>
            <pre aria-label="Endpoint address">{endpoint}</pre>
            <p className="muted">
              Client configuration (replace the key with one made below):
            </p>
            <pre aria-label="Client configuration">{config}</pre>
          </>
        ) : (
          <p className="muted">
            Not published yet. Publishing saves the tools as a numbered version
            and starts answering at the address above; nothing is deployed.
          </p>
        )}
        <button
          disabled={busy}
          onClick={() =>
            act("Published.", () => api(`/servers/${serverId}/publish`, "POST"))
          }
        >
          Publish current tools as a new version
        </button>
      </section>

      <section>
        <h2>Versions</h2>
        {versions && versions.versions.length === 0 && (
          <p className="muted">No versions yet.</p>
        )}
        <ul>
          {versions?.versions.map((v) => (
            <li key={v.version}>
              Version {v.version} · {v.toolCount} tool
              {v.toolCount === 1 ? "" : "s"} ·{" "}
              {new Date(v.createdAt).toLocaleString()}{" "}
              {v.live ? (
                <strong>live</strong>
              ) : (
                <button
                  disabled={busy}
                  onClick={() =>
                    act(`Rolled back to version ${v.version}.`, () =>
                      api(`/servers/${serverId}/rollback`, "POST", {
                        version: v.version,
                      }),
                    )
                  }
                >
                  Make live
                </button>
              )}
            </li>
          ))}
        </ul>
      </section>

      <section>
        <h2>Access keys</h2>
        <p className="muted">
          An agent needs a key to call this server. A key opens only this
          server. It is shown once; only a fingerprint is kept.
        </p>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void act("Key created.", async () => {
              const made = await api<{ key: string }>(
                `/servers/${serverId}/access-keys`,
                "POST",
                { name: keyName },
              );
              setNewKey(made.key);
              setKeyName("");
            });
          }}
        >
          <label>
            Name{" "}
            <input
              value={keyName}
              onChange={(e) => setKeyName(e.target.value)}
              maxLength={80}
              required
              placeholder="for example: my coding agent"
            />
          </label>{" "}
          <button disabled={busy}>Create key</button>
        </form>
        {newKey && (
          <div className="card" role="status">
            <p>Copy this key now. It will not be shown again.</p>
            <pre aria-label="New access key">{newKey}</pre>
            <button onClick={() => setNewKey(null)}>I have copied it</button>
          </div>
        )}
        <ul>
          {keys.map((k) => (
            <li key={k.id}>
              {k.name} · <code>{k.prefix}…</code> ·{" "}
              {k.revokedAt
                ? "revoked"
                : k.lastUsedAt
                  ? `last used ${new Date(k.lastUsedAt).toLocaleString()}`
                  : "never used"}{" "}
              {!k.revokedAt && (
                <button
                  disabled={busy}
                  onClick={() =>
                    act("Key revoked.", () =>
                      api(`/servers/${serverId}/access-keys/${k.id}`, "DELETE"),
                    )
                  }
                >
                  Revoke
                </button>
              )}
            </li>
          ))}
        </ul>
      </section>

      <section>
        <h2>Python packages</h2>
        <p className="muted">
          Exact pins, one per line (for example <code>idna==3.7</code>). List
          every package the tools need, as <code>pip freeze</code> would. They
          are installed from prebuilt wheels when you publish.
        </p>
        <textarea
          aria-label="Python requirements"
          rows={4}
          value={requirements}
          onChange={(e) => setRequirements(e.target.value)}
        />
        <div>
          <button
            disabled={busy}
            onClick={() =>
              act("Packages saved. Publish again to use them.", () =>
                api(`/servers/${serverId}/requirements`, "PUT", {
                  requirements: requirements
                    .split("\n")
                    .map((l) => l.trim())
                    .filter(Boolean),
                }),
              )
            }
          >
            Save packages
          </button>
        </div>
      </section>
    </>
  );
}
