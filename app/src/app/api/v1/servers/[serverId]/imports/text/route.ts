import { draftToolFromText } from "@/server/draft-service";
import { handle } from "@/server/rest";

/**
 * Body: {"text": "curl https://api.example.com/pets/42"}. A model drafts one REST tool
 * from the text; it arrives as a suggested tool to accept. Needs the workspace's
 * suggestions switch on.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ serverId: string }> },
) {
  const { serverId } = await params;
  return handle(request, ({ db, caller, body }) =>
    draftToolFromText(db, caller, serverId, (body ?? {}) as { text: string }),
  );
}
