"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState, type FormEvent } from "react";
import { authClient } from "@/lib/auth-client";
import { trpc } from "@/lib/trpc";

export default function Dashboard() {
  const router = useRouter();
  const { data: session, isPending } = authClient.useSession();
  const workspaces = authClient.useListOrganizations();
  const [workspaceId, setWorkspaceId] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    if (!isPending && !session) router.push("/sign-in");
  }, [isPending, session, router]);

  const list = workspaces.data ?? [];
  const selected = workspaceId || list[0]?.id || "";

  async function createWorkspace(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const name = String(new FormData(form).get("name")).trim();
    const slug = `${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${crypto.randomUUID().slice(0, 8)}`;
    const { data, error } = await authClient.organization.create({
      name,
      slug,
    });
    if (error) return setError(error.message ?? "Could not create workspace");
    form.reset();
    setError("");
    if (data) setWorkspaceId(data.id);
  }

  if (isPending || !session) return null;

  return (
    <>
      <h1>Workspaces</h1>
      <p className="muted">
        Signed in as {session.user.email}{" "}
        <button
          type="button"
          onClick={async () => {
            await authClient.signOut();
            router.push("/sign-in");
          }}
        >
          Sign out
        </button>
      </p>
      <form onSubmit={createWorkspace}>
        <input name="name" placeholder="New workspace name" required />
        <button type="submit">Create workspace</button>
      </form>
      {error && <p className="error">{error}</p>}

      {list.length > 0 && (
        <>
          <label>
            Workspace:{" "}
            <select
              value={selected}
              onChange={(e) => setWorkspaceId(e.target.value)}
            >
              {list.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name}
                </option>
              ))}
            </select>
          </label>
          <p>
            <Link href={`/workspaces/${selected}/secrets`}>Manage secrets</Link>
          </p>
          <SuggestionSwitch workspaceId={selected} />
          <Servers workspaceId={selected} />
        </>
      )}
    </>
  );
}

function SuggestionSwitch({ workspaceId }: { workspaceId: string }) {
  const utils = trpc.useUtils();
  const settings = trpc.workspaceSettings.get.useQuery({ workspaceId });
  const update = trpc.workspaceSettings.update.useMutation({
    onSuccess: () => utils.workspaceSettings.get.invalidate({ workspaceId }),
  });
  return (
    <p>
      <label>
        <input
          type="checkbox"
          checked={settings.data?.suggestionsEnabled ?? false}
          disabled={settings.isLoading || update.isPending}
          onChange={(e) =>
            update.mutate({
              workspaceId,
              suggestionsEnabled: e.target.checked,
            })
          }
        />{" "}
        Suggest tools from skipped Python functions
      </label>
      <br />
      <span className="muted">
        When on, an import sends the source of skipped functions (private names
        and untyped parameters) to an AI model, which proposes tools you can
        accept or reject. Files that contain a credential are never sent. Off by
        default.
      </span>
      {update.error && <span className="error"> {update.error.message}</span>}
    </p>
  );
}

function Servers({ workspaceId }: { workspaceId: string }) {
  const utils = trpc.useUtils();
  const servers = trpc.server.list.useQuery({ workspaceId });
  const create = trpc.server.create.useMutation({
    onSuccess: () => utils.server.list.invalidate({ workspaceId }),
  });

  return (
    <>
      <h2>Servers</h2>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          const form = e.currentTarget;
          const name = String(new FormData(form).get("name"));
          create.mutate(
            { workspaceId, name },
            { onSuccess: () => form.reset() },
          );
        }}
      >
        <input name="name" placeholder="New server name" required />
        <button type="submit">Create empty server</button>
      </form>
      {create.error && <p className="error">{create.error.message}</p>}
      {servers.data?.length === 0 && <p className="muted">No servers yet.</p>}
      {servers.data?.map((s) => (
        <div className="card" key={s.id}>
          <Link href={`/servers/${s.id}`}>{s.name}</Link>
        </div>
      ))}
    </>
  );
}
