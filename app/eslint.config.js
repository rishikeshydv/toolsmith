import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["src/server/importers/openapi-worker-source.ts", ".next"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
);
