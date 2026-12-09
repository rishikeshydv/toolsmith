"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { useState, type FormEvent } from "react";
import { trpc } from "@/lib/trpc";

type Kind = "apiKey" | "bearer" | "basic";

/** Reads the fields of a secret form into the shape the vault expects. */
function readSecret(kind: Kind, data: FormData) {
  const field = (n: string) => String(data.get(n) ?? "");
  if (kind === "apiKey") {
    return {
      type: "apiKey",
      name: field("keyName"),
      in: field("keyIn"),
      value: field("value"),
    };
  }
  if (kind === "bearer") return { type: "bearer", token: field("token") };
  return {
    type: "basic",
    username: field("username"),
    password: field("password"),
  };
}

function SecretFields({ kind }: { kind: Kind }) {
  if (kind === "apiKey") {
    return (
      <>
        <input
          name="keyName"
          placeholder="Header or parameter name, e.g. X-Api-Key"
          required
          aria-label="Key name"
        />
        <select name="keyIn" aria-label="Sent in">
          <option value="header">sent in a header</option>
          <option value="query">sent in the query string</option>
        </select>
        <input
          name="value"
          type="password"
          placeholder="The key"
          required
          autoComplete="off"
          aria-label="Key value"
        />
      </>
    );
  }
  if (kind === "bearer") {
    return (
      <input
        name="token"
        type="password"
        placeholder="The token"
        required
        autoComplete="off"
        aria-label="Token"
      />
    );
  }
  return (
    <>
      <input
        name="username"
        placeholder="Username"
        required
        autoComplete="off"
        aria-label="Username"
      />
      <input
        name="password"
        type="password"
        placeholder="Password"
        required
        autoComplete="off"
        aria-label="Password"
      />
    </>
  );
}

export default function SecretsPage() {
  const { workspaceId } = useParams<{ workspaceId: string }>();
  const utils = trpc.useUtils();
  const list = trpc.secret.list.useQuery({ workspaceId });
  const refresh = () => utils.secret.list.invalidate({ workspaceId });
  const create = trpc.secret.create.useMutation({ onSuccess: refresh });
  const rotate = trpc.secret.rotate.useMutation({ onSuccess: refresh });
  const del = trpc.secret.delete.useMutation({ onSuccess: refresh });

  const [kind, setKind] = useState<Kind>("bearer");
  const [rotating, setRotating] = useState<{ name: string; kind: Kind } | null>(
    null,
  );

  function onCreate(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const data = new FormData(form);
    create.mutate(
      {
        workspaceId,
        name: String(data.get("name")),
        secret: readSecret(kind, data),
      },
      { onSuccess: () => form.reset() },
    );
  }

  function onRotate(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!rotating) return;
    const form = e.currentTarget;
    rotate.mutate(
      {
        workspaceId,
        name: rotating.name,
        secret: readSecret(rotating.kind, new FormData(form)),
      },
      { onSuccess: () => setRotating(null) },
    );
  }

  return (
    <>
      <nav>
        <Link href="/dashboard">← Workspaces</Link>
      </nav>
      <h1>Secrets</h1>
      <p className="muted">
        Credentials for the APIs your tools call. They are encrypted, and a
        value is never shown again after you save it. Tools refer to a secret by
        its name.
      </p>

      {list.data?.length === 0 && <p className="muted">No secrets yet.</p>}
      {list.data?.map((s) => (
        <div className="card" key={s.id}>
          <strong>{s.name}</strong> <span className="muted">{s.type}</span>
          {s.type === "apiKey" && (
            <span className="muted">
              {" "}
              · {String(s.publicMeta["name"])} in {String(s.publicMeta["in"])}
            </span>
          )}
          <div className="muted">
            {s.usedBy.length > 0
              ? `Used by: ${s.usedBy.join(", ")}`
              : "Not used by any tool"}
          </div>
          <div className="row">
            <button
              type="button"
              onClick={() =>
                setRotating({ name: s.name, kind: s.type as Kind })
              }
              aria-label={`Replace ${s.name}`}
            >
              Replace value
            </button>
            <button
              type="button"
              onClick={() => del.mutate({ workspaceId, name: s.name })}
              aria-label={`Delete ${s.name}`}
            >
              Delete
            </button>
          </div>
          {rotating?.name === s.name && (
            <form onSubmit={onRotate}>
              <SecretFields kind={rotating.kind} />
              <div className="row">
                <button type="submit">Save new value</button>
                <button type="button" onClick={() => setRotating(null)}>
                  Cancel
                </button>
              </div>
              {rotate.error && <p className="error">{rotate.error.message}</p>}
            </form>
          )}
        </div>
      ))}
      {del.error && <p className="error">{del.error.message}</p>}

      <h2>Add a secret</h2>
      <form onSubmit={onCreate}>
        <input
          name="name"
          placeholder="Name, e.g. github-token"
          required
          aria-label="Secret name"
        />
        <select
          value={kind}
          onChange={(e) => setKind(e.target.value as Kind)}
          aria-label="Secret type"
        >
          <option value="bearer">Bearer token</option>
          <option value="apiKey">API key</option>
          <option value="basic">Basic auth (username and password)</option>
        </select>
        <SecretFields kind={kind} key={kind} />
        <button type="submit" disabled={create.isPending}>
          Save secret
        </button>
        {create.error && <p className="error">{create.error.message}</p>}
      </form>
    </>
  );
}
