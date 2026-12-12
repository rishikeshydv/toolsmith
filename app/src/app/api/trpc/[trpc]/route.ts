import { TRPCError } from "@trpc/server";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import { AppError } from "@/server/errors";
import { callerFrom, getEnv } from "@/server/context";
import { assertSameOrigin, withLimitedBody } from "@/server/request-guards";
import { appRouter } from "@/server/trpc";

/** The biggest request body the tRPC endpoint reads. Imports allow up to 5 MB of text. */
const MAX_BODY_BYTES = 10 * 1024 * 1024;

async function handler(incoming: Request) {
  let request: Request;
  try {
    assertSameOrigin(incoming);
    request = await withLimitedBody(incoming, MAX_BODY_BYTES);
  } catch (e) {
    if (e instanceof AppError) {
      return Response.json(e.toJSON(), { status: e.status });
    }
    throw e;
  }
  return fetchRequestHandler({
    endpoint: "/api/trpc",
    req: request,
    router: appRouter,
    createContext: async () => {
      try {
        return {
          db: (await getEnv()).db,
          caller: await callerFrom(request.headers),
        };
      } catch (e) {
        if (e instanceof AppError) {
          throw new TRPCError({ code: "UNAUTHORIZED", message: e.message });
        }
        throw e;
      }
    },
  });
}

export { handler as GET, handler as POST };
