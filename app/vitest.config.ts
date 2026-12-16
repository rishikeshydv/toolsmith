import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Several tests feed the importers and the executors deliberately heavy
    // input. They finish in a second or two on a developer machine, but a
    // shared CI runner is several times slower and runs test files in
    // parallel, so the 5 second default fails them by accident.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
