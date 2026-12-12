export interface Issue {
  path: string;
  message: string;
}

/** An error the API turns into a clean response with this status code. */
export class AppError extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 409 | 413 | 415 | 500 | 502,
    readonly code: string,
    message: string,
    readonly issues: Issue[] = [],
  ) {
    super(message);
  }

  toJSON() {
    return {
      error: { code: this.code, message: this.message, issues: this.issues },
    };
  }
}

export const notFound = (what: string) =>
  new AppError(404, "not_found", `${what} not found`);
