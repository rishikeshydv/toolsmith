import type { NextConfig } from "next";

const config: NextConfig = {
  // PGlite ships WASM and must not be bundled; Next loads it from node_modules.
  serverExternalPackages: ["@electric-sql/pglite", "pg"],
  // Small self-contained build for the staging container image.
  output: "standalone",
  // Next would otherwise write an AGENTS.md into app/ on every dev start.
  agentRules: false,
  experimental: { agentUpgrade: false },
};

export default config;
