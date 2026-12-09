import { expect, test } from "vitest";
import { APP_NAME } from "../src/index";

test("app module loads", () => {
  expect(APP_NAME).toBe("toolsmith-app");
});
