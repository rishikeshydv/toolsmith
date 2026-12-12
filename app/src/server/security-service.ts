import { scoreServer, type SecurityScore } from "../shared/security-score";
import type { Db } from "./db";
import { listAccessKeys } from "./publish-service";
import { getServer, getServerFiles, listTools, type Caller } from "./services";

/** The security score of a server as it is right now (its current tools, files, pins and keys). */
export async function getSecurityScore(
  db: Db,
  caller: Caller,
  serverId: string,
): Promise<SecurityScore> {
  const server = await getServer(db, caller, serverId);
  const [records, files, keys] = await Promise.all([
    listTools(db, caller, serverId),
    getServerFiles(db, caller, serverId),
    listAccessKeys(db, caller, serverId),
  ]);
  return scoreServer({
    tools: records.map((t) => t.definition),
    files,
    requirements: (server.requirements as string[] | null) ?? [],
    accessKeys: keys,
  });
}
