import { handleInternal, resolveForGateway } from "@/server/internal-gateway";

export async function POST(request: Request) {
  return handleInternal(request, resolveForGateway);
}
