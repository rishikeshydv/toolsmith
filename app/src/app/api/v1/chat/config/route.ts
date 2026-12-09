import { CHAT_MODELS } from "@/server/chat/service";
import { handle } from "@/server/rest";

/** The models Try Chat offers, and whether the server has a model API key. */
export function GET(request: Request) {
  return handle(request, async () => ({
    models: CHAT_MODELS,
    configured: Boolean(process.env["ANTHROPIC_API_KEY"]),
  }));
}
