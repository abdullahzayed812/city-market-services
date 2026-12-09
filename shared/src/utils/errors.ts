export class AppError extends Error {
  constructor(public statusCode: number, message: string, public isOperational = true) {
    super(message);
    Object.setPrototypeOf(this, AppError.prototype);
  }
}

export class ValidationError extends AppError {
  constructor(message: string) {
    super(400, message);
  }
}

export class UnauthorizedError extends AppError {
  constructor(message = "unauthorized") {
    super(401, message);
  }
}

export class ForbiddenError extends AppError {
  constructor(message = "forbidden") {
    super(403, message);
  }
}

export class NotFoundError extends AppError {
  constructor(message: string) {
    super(404, message);
  }
}

/** Upper bound for a Retry-After value (one day). Larger requests are clamped to it. */
export const MAX_RETRY_AFTER_SECONDS = 24 * 60 * 60;

/**
 * Normalizes a Retry-After delay to a valid HTTP delay-seconds value (a non-negative
 * integer), or undefined when there is nothing valid to send. Fractions round up, values
 * above MAX_RETRY_AFTER_SECONDS are clamped; NaN, infinities, negatives and non-numbers
 * give undefined (no header).
 */
export const normalizeRetryAfterSeconds = (value: unknown): number | undefined => {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  return Math.min(MAX_RETRY_AFTER_SECONDS, Math.ceil(value));
};

/**
 * 503 app_unavailable: the caller's app does not accept new work right now (MEM App
 * Experience Control: maintenance, emergency or coming soon with block-new-work). Clients
 * refresh their app config when they see it. The shared errorHandler sends `Retry-After`
 * when retryAfterSeconds is set; there is no default delay.
 */
export class AppUnavailableError extends AppError {
  static readonly CODE = "app_unavailable";
  /** Normalized delay for the Retry-After header; undefined → no header. */
  readonly retryAfterSeconds?: number;

  constructor(options: { retryAfterSeconds?: number } = {}) {
    super(503, AppUnavailableError.CODE);
    // AppError pins the prototype to AppError.prototype; restore ours so instanceof works
    Object.setPrototypeOf(this, AppUnavailableError.prototype);
    this.name = "AppUnavailableError";
    const retryAfterSeconds = normalizeRetryAfterSeconds(options.retryAfterSeconds);
    if (retryAfterSeconds !== undefined) this.retryAfterSeconds = retryAfterSeconds;
  }
}
