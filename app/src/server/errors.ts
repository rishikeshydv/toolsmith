export interface Issue {
  path: string;
  message: string;
}

const MAX_MESSAGE = 4000;
const MAX_ISSUES = 200;
const MAX_PATH = 200;
const MAX_ISSUE_MESSAGE = 500;
/** All issues together: an error is never more than about this much of the sender's own text. */
const MAX_ISSUES_TOTAL = 16_000;

/**
 * Makes text from outside (a key of an uploaded spec, a file path, a line of a
 * broken file) safe to send back in an error: no control characters (a NUL, an
 * escape, the C1 controls some terminals act on, line and paragraph separators,
 * or the characters that reorder text), and cut to `max` characters, so an
 * error can never echo megabytes of the sender's own input. A cut path keeps
 * its end (`keepTail` characters), where the file name and the line and column
 * are.
 */
export function clip(text: string, max: number, keepTail = 0): string {
  /* eslint-disable no-control-regex */
  const plain = text.replace(
    /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g,
    "?",
  );
  /* eslint-enable no-control-regex */
  if (plain.length <= max) return plain;
  const tail = Math.min(keepTail, Math.floor(max / 2));
  const head = max - 3 - tail;
  return `${plain.slice(0, head)}...${tail > 0 ? plain.slice(-tail) : ""}`;
}

function clipIssues(issues: Issue[]): Issue[] {
  const out: Issue[] = [];
  let total = 0;
  for (const issue of issues) {
    if (out.length >= MAX_ISSUES) break;
    const path = clip(issue.path, MAX_PATH, 80);
    const message = clip(issue.message, MAX_ISSUE_MESSAGE);
    total += path.length + message.length;
    if (total > MAX_ISSUES_TOTAL) break;
    out.push({ path, message });
  }
  if (out.length < issues.length) {
    out.push({
      path: "",
      message: `and ${issues.length - out.length} more`,
    });
  }
  return out;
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
    super(clip(message, MAX_MESSAGE, 200));
    this.issues = clipIssues(issues);
  }

  toJSON() {
    return {
      error: { code: this.code, message: this.message, issues: this.issues },
    };
  }
}

export const notFound = (what: string) =>
  new AppError(404, "not_found", `${what} not found`);
