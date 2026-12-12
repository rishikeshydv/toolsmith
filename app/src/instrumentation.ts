/**
 * Runs once when the server starts. A wrong or missing vault key or signing
 * secret stops the process here, with a clear message, instead of leaving a
 * server that answers pages and fails every API call.
 */
export async function register() {
  if (process.env["NEXT_RUNTIME"] !== "nodejs") return;
  const { getEnv } = await import("./server/context");
  try {
    await getEnv();
  } catch (e) {
    console.error(
      `Toolsmith cannot start: ${e instanceof Error ? e.message : String(e)}`,
    );
    process.exit(1);
  }
}
