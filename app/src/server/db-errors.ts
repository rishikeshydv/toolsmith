import { AppError } from "./errors";

/** The five-character Postgres error code of a database error, looking through wrappers. */
function codeOf(e: unknown): string | undefined {
  let current: unknown = e;
  for (let depth = 0; depth < 5 && current; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) return code;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

/**
 * Turns the few database errors that a user's input can cause into the clean
 * answer they deserve instead of a plain 500: a name that is already taken
 * (when two requests race past the check), and text with a NUL character,
 * which Postgres cannot store. Returns null for anything else.
 */
export function mapDbError(e: unknown): AppError | null {
  switch (codeOf(e)) {
    case "23505":
      return new AppError(409, "conflict", "that already exists");
    case "22021":
    case "22P05":
      return new AppError(
        400,
        "invalid_input",
        "text may not contain the NUL (zero) character",
      );
    default:
      return null;
  }
}
