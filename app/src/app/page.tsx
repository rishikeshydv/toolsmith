"use client";

import Link from "next/link";
import { authClient } from "@/lib/auth-client";

export default function Home() {
  const { data: session, isPending } = authClient.useSession();
  return (
    <>
      <h1>Toolsmith</h1>
      <p>Build MCP servers faster, then scale with them.</p>
      {isPending ? null : session ? (
        <Link href="/dashboard">Go to your workspaces</Link>
      ) : (
        <nav>
          <Link href="/sign-up">Sign up</Link>
          <Link href="/sign-in">Sign in</Link>
        </nav>
      )}
    </>
  );
}
