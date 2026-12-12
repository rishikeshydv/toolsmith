export interface Issue {
  path: string;
  message: string;
}

const MAX_MESSAGE = 4000;
const MAX_ISSUES = 200;
const MAX_PATH = 200;

/**
 * Makes text from outside (a key of an uploaded spec, a file path) safe to
 * send back in an error: no control characters (a NUL, an escape), and cut to
 * `max` characters, so an error can never echo megabytes of the sender's own
 * input or carry bytes that a log or a terminal would act on.
 */
export function clip(text: string, max: number): string {
  // eslint-disable-next-line no-control-regex
  const plain = text.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "?");
  return plain.length > max ? `${plain.slice(0, max - 3)}...` : plain;
}

/** An error the API turns into a clean response with this status code. */
export class AppError extends Error {
  readonly issues: Issue[];

  constructor(
    readonly status: 400 | 401 | 403 | 404 | 409 | 413 | 415 | 500 | 502,
    readonly code: string,
    message: string,
    issues: Issue[] = [],
  ) {
    super(clip(message, MAX_MESSAGE));
    this.issues = issues.slice(0, MAX_ISSUES).map((i) => ({
      path: clip(i.path, MAX_PATH),
      message: clip(i.message, MAX_MESSAGE),
    }));
  }

  toJSON() {
    return {
      error: { code: this.code, message: this.message, issues: this.issues },
    };
  }
}

export const notFound = (what: string) =>
  new AppError(404, "not_found", `${what} not found`);
