import { handle } from "@/server/rest";
import { rejectSuggestion } from "@/server/suggestions-service";

/** Discards a suggested tool; the same function is not suggested again until its source changes. */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ toolId: string }> },
) {
  const { toolId } = await params;
  return handle(request, ({ db, caller }) =>
    rejectSuggestion(db, caller, toolId),
  );
}
