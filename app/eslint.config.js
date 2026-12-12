import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: [
      "src/server/importers/openapi-worker-source.ts",
      "src/server/export/template-source.ts",
      "export-template",
      ".next",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
);
