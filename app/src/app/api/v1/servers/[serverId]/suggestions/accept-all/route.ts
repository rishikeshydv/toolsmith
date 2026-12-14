import { handle } from "@/server/rest";
import { acceptAllSuggestions } from "@/server/suggestions-service";

/** Accepts every waiting suggestion except those made from private functions. */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ serverId: string }> },
) {
  const { serverId } = await params;
  return handle(request, ({ db, caller }) =>
    acceptAllSuggestions(db, caller, serverId),
  );
}
