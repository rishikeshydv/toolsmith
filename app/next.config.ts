import type { NextConfig } from "next";

const config: NextConfig = {
  // A walkthrough can run its own dev server beside one already running by naming another build folder.
  distDir: process.env["NEXT_DIST_DIR"] ?? ".next",
  // PGlite ships WASM and re2 is a native addon; neither can be bundled, so Next loads them from node_modules.
  serverExternalPackages: ["@electric-sql/pglite", "pg", "re2", "ajv"],
  // Small self-contained build for the staging container image.
  output: "standalone",
  // Next would otherwise write an AGENTS.md into app/ on every dev start.
  agentRules: false,
  experimental: { agentUpgrade: false },
};

export default config;
