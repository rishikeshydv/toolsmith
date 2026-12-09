import { TRPCError } from "@trpc/server";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import { AppError } from "@/server/errors";
import { callerFrom, getEnv } from "@/server/context";
import { appRouter } from "@/server/trpc";

function handler(request: Request) {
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
