import { initTRPC, TRPCError } from "@trpc/server";
import { z } from "zod";
import type { Db } from "./db";
import { callTool } from "./execution/call";
import { mapDbError } from "./db-errors";
import { AppError } from "./errors";
import * as secretsService from "./secrets-service";
import * as services from "./services";
import * as suggestionsService from "./suggestions-service";

export interface TrpcContext {
  db: Db;
  caller: services.Caller;
}

const t = initTRPC.context<TrpcContext>().create();

const CODES = {
  400: "BAD_REQUEST",
  401: "UNAUTHORIZED",
  403: "FORBIDDEN",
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
  const known = result.ok
    ? null
    : result.error.cause instanceof AppError
      ? result.error.cause
      : mapDbError(result.error.cause);
  if (!result.ok && known) {
    const e = known;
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
  library: t.router({
    /** Every active tool in a workspace, to drag onto a server. */
    list: procedure
      .input(z.object({ workspaceId: z.string() }))
      .query(({ ctx, input }) =>
        services.listWorkspaceTools(ctx.db, ctx.caller, input.workspaceId),
      ),
  }),
  secret: t.router({
    list: procedure
      .input(z.object({ workspaceId: z.string() }))
      .query(({ ctx, input }) =>
        secretsService.listSecrets(ctx.db, ctx.caller, input.workspaceId),
      ),
    create: procedure
      .input(
        z.object({
          workspaceId: z.string(),
          name: z.string(),
          secret: z.unknown(),
        }),
      )
      .mutation(({ ctx, input }) =>
        secretsService.createSecret(ctx.db, ctx.caller, input.workspaceId, {
          name: input.name,
          secret: input.secret,
        }),
      ),
    rotate: procedure
      .input(
        z.object({
          workspaceId: z.string(),
          name: z.string(),
          secret: z.unknown(),
        }),
      )
      .mutation(({ ctx, input }) =>
        secretsService.rotateSecret(
          ctx.db,
          ctx.caller,
          input.workspaceId,
          input.name,
          {
            secret: input.secret,
          },
        ),
      ),
    delete: procedure
      .input(z.object({ workspaceId: z.string(), name: z.string() }))
      .mutation(({ ctx, input }) =>
        secretsService.deleteSecret(
          ctx.db,
          ctx.caller,
          input.workspaceId,
          input.name,
        ),
      ),
  }),
  workspaceSettings: t.router({
    get: procedure
      .input(z.object({ workspaceId: z.string() }))
      .query(({ ctx, input }) =>
        suggestionsService.getWorkspaceSettings(
          ctx.db,
          ctx.caller,
          input.workspaceId,
        ),
      ),
    update: procedure
      .input(
        z.object({ workspaceId: z.string(), suggestionsEnabled: z.boolean() }),
      )
      .mutation(({ ctx, input }) =>
        suggestionsService.updateWorkspaceSettings(
          ctx.db,
          ctx.caller,
          input.workspaceId,
          { suggestionsEnabled: input.suggestionsEnabled },
        ),
      ),
  }),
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
        services.listTools(ctx.db, ctx.caller, input.serverId, {
          includeSuggested: true,
        }),
      ),
    get: procedure
      .input(z.object({ toolId: z.string(), version: z.number().optional() }))
      .query(({ ctx, input }) =>
        services.getTool(ctx.db, ctx.caller, input.toolId, input.version),
      ),
    removed: procedure
      .input(z.object({ serverId: z.string() }))
      .query(({ ctx, input }) =>
        services.listRemovedTools(ctx.db, ctx.caller, input.serverId),
      ),
    accept: procedure
      .input(z.object({ toolId: z.string() }))
      .mutation(({ ctx, input }) =>
        suggestionsService.acceptSuggestion(ctx.db, ctx.caller, input.toolId),
      ),
    reject: procedure
      .input(z.object({ toolId: z.string() }))
      .mutation(({ ctx, input }) =>
        suggestionsService.rejectSuggestion(ctx.db, ctx.caller, input.toolId),
      ),
    acceptAll: procedure
      .input(z.object({ serverId: z.string() }))
      .mutation(({ ctx, input }) =>
        suggestionsService.acceptAllSuggestions(
          ctx.db,
          ctx.caller,
          input.serverId,
        ),
      ),
    remove: procedure
      .input(z.object({ toolId: z.string() }))
      .mutation(({ ctx, input }) =>
        services.removeTool(ctx.db, ctx.caller, input.toolId),
      ),
    restore: procedure
      .input(z.object({ toolId: z.string() }))
      .mutation(({ ctx, input }) =>
        services.restoreTool(ctx.db, ctx.caller, input.toolId),
      ),
    revert: procedure
      .input(z.object({ toolId: z.string(), version: z.number().int().min(1) }))
      .mutation(({ ctx, input }) =>
        services.revertTool(ctx.db, ctx.caller, input.toolId, input.version),
      ),
    copy: procedure
      .input(
        z.object({
          serverId: z.string(),
          fromToolId: z.string(),
          name: z.string().optional(),
        }),
      )
      .mutation(({ ctx, input }) =>
        services.copyTool(ctx.db, ctx.caller, input.serverId, {
          fromToolId: input.fromToolId,
          name: input.name,
        }),
      ),
    invoke: procedure
      .input(
        z.object({
          toolId: z.string(),
          arguments: z.record(z.string(), z.unknown()),
        }),
      )
      .mutation(({ ctx, input }) =>
        callTool(ctx.db, ctx.caller, input.toolId, {
          arguments: input.arguments,
        }),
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
