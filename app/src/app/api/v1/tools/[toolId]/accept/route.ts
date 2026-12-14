import { handle } from "@/server/rest";
import { acceptSuggestion } from "@/server/suggestions-service";

/** Makes a suggested tool an ordinary tool. */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ toolId: string }> },
) {
  const { toolId } = await params;
  return handle(request, ({ db, caller }) =>
    acceptSuggestion(db, caller, toolId),
  );
}
