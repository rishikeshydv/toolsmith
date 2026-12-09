import { initTRPC, TRPCError } from "@trpc/server";
import { z } from "zod";
import type { Db } from "./db";
import { AppError } from "./errors";
import * as services from "./services";

export interface TrpcContext {
  db: Db;
  caller: services.Caller;
}

const t = initTRPC.context<TrpcContext>().create();

const CODES = {
  400: "BAD_REQUEST",
  401: "UNAUTHORIZED",
  404: "NOT_FOUND",
  409: "CONFLICT",
  413: "PAYLOAD_TOO_LARGE",
  415: "UNSUPPORTED_MEDIA_TYPE",
  500: "INTERNAL_SERVER_ERROR",
  502: "BAD_GATEWAY",
} as const;

/** Keeps the service layer's clear messages when an error crosses tRPC. */
const translateErrors = t.middleware(async ({ next }) => {
  const result = await next();
  if (!result.ok && result.error.cause instanceof AppError) {
    const e = result.error.cause;
    throw new TRPCError({
      code: CODES[e.status],
      message: e.message,
      cause: e,
    });
  }
  return result;
});

const procedure = t.procedure.use(translateErrors);

export const appRouter = t.router({
  server: t.router({
    list: procedure
      .input(z.object({ workspaceId: z.string() }))
      .query(({ ctx, input }) =>
        services.listServers(ctx.db, ctx.caller, input.workspaceId),
      ),
    get: procedure
      .input(z.object({ serverId: z.string() }))
      .query(({ ctx, input }) =>
        services.getServer(ctx.db, ctx.caller, input.serverId),
      ),
    create: procedure
      .input(z.object({ workspaceId: z.string(), name: z.string() }))
      .mutation(({ ctx, input }) =>
        services.createServer(ctx.db, ctx.caller, input.workspaceId, {
          name: input.name,
        }),
      ),
  }),
  tool: t.router({
    list: procedure
      .input(z.object({ serverId: z.string() }))
      .query(({ ctx, input }) =>
        services.listTools(ctx.db, ctx.caller, input.serverId),
      ),
    get: procedure
      .input(z.object({ toolId: z.string(), version: z.number().optional() }))
      .query(({ ctx, input }) =>
        services.getTool(ctx.db, ctx.caller, input.toolId, input.version),
      ),
    versions: procedure
      .input(z.object({ toolId: z.string() }))
      .query(({ ctx, input }) =>
        services.listToolVersions(ctx.db, ctx.caller, input.toolId),
      ),
    // The definition is validated by the service, so REST and UI report the same errors.
    create: procedure
      .input(z.object({ serverId: z.string(), definition: z.unknown() }))
      .mutation(({ ctx, input }) =>
        services.createTool(
          ctx.db,
          ctx.caller,
          input.serverId,
          input.definition,
        ),
      ),
    update: procedure
      .input(z.object({ toolId: z.string(), definition: z.unknown() }))
      .mutation(({ ctx, input }) =>
        services.updateTool(ctx.db, ctx.caller, input.toolId, input.definition),
      ),
  }),
});

export type AppRouter = typeof appRouter;
