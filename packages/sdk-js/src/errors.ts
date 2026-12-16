import type { ErrorDetail, Job } from "./types";

/** Base class for every error this package throws. */
export class AstorieError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = new.target.name;
  }
}

/**
 * No trustworthy HTTP response (DNS, refused, reset, TLS). The outcome of a submit is unknown:
 * recover it with the same `idempotencyKey`.
 */
export class APIConnectionError extends AstorieError {
  readonly idempotencyKey: string | undefined;

  constructor(message: string, options: { idempotencyKey?: string | undefined; cause?: unknown } = {}) {
    super(message, { cause: options.cause });
    this.idempotencyKey = options.idempotencyKey;
  }
}

/** A single HTTP request exceeded the client's request timeout. */
export class APITimeoutError extends APIConnectionError {}

export interface APIStatusErrorInit {
  status: number;
  code: string | undefined;
  retryable: boolean | undefined;
  details: ErrorDetail[];
  requestId: string | undefined;
  jobId: string | undefined;
  retryAfterSeconds: number | undefined;
  body: unknown;
  idempotencyKey: string | undefined;
}

/**
 * The server answered with a non-success status. Every field comes from the server's error
 * envelope (API v0.1 section 7) verbatim; `body` keeps the whole parsed response.
 */
export class APIStatusError extends AstorieError {
  readonly status: number;
  readonly code: string | undefined;
  readonly retryable: boolean | undefined;
  readonly details: ErrorDetail[];
  readonly requestId: string | undefined;
  readonly jobId: string | undefined;
  readonly retryAfterSeconds: number | undefined;
  readonly body: unknown;
  readonly idempotencyKey: string | undefined;

  constructor(message: string, init: APIStatusErrorInit) {
    super(init.requestId === undefined ? message : `${message} (request_id ${init.requestId})`);
    this.status = init.status;
    this.code = init.code;
    this.retryable = init.retryable;
    this.details = init.details;
    this.requestId = init.requestId;
    this.jobId = init.jobId;
    this.retryAfterSeconds = init.retryAfterSeconds;
    this.body = init.body;
    this.idempotencyKey = init.idempotencyKey;
  }
}

/** 400 / 413 / 415 / 422: correct the request; never retried. */
export class InvalidRequestError extends APIStatusError {}
/** 401. */
export class AuthenticationError extends APIStatusError {}
/** 402: funds, key budget, debt or price ceiling. See `code`. */
export class PaymentRequiredError extends APIStatusError {}
/** 402 `insufficient_funds`. */
export class InsufficientFundsError extends PaymentRequiredError {}
/** 403. */
export class PermissionDeniedError extends APIStatusError {}
/** 404, identical for absent and foreign resources. */
export class NotFoundError extends APIStatusError {}
/** 409: inspect the existing resource; the SDK never creates a replacement job. */
export class ConflictError extends APIStatusError {}
/** 409 `idempotency_key_conflict`: the key was used for a different request. */
export class IdempotencyKeyConflictError extends ConflictError {}
/** 409 `job_not_cancelable`: the job already has a final outcome; see `jobId`. */
export class JobNotCancelableError extends ConflictError {}
/** 410, e.g. `quote_expired`. */
export class GoneError extends APIStatusError {}
/** 429 `rate_limited` / `queue_full`. */
export class RateLimitError extends APIStatusError {}
/** 5xx. For a submit the outcome may be unknown: recover with the same key. */
export class ServerError extends APIStatusError {}

/**
 * Object storage refused the upload PUT (expired URL, wrong headers, size mismatch, ...). The
 * file was allocated but holds no bytes: call `uploadFile()` again with `idempotencyKey`, or
 * with a new key once the URL has expired. `body` is storage's own (usually plain-text) answer.
 */
export class UploadError extends AstorieError {
  readonly status: number;
  readonly fileId: string;
  readonly idempotencyKey: string;
  readonly body: string;

  constructor(message: string, init: { status: number; fileId: string; idempotencyKey: string; body: string }) {
    super(message);
    this.status = init.status;
    this.fileId = init.fileId;
    this.idempotencyKey = init.idempotencyKey;
    this.body = init.body;
  }
}

/**
 * Fetching a result asset failed (expired or deleted result, storage error). Nothing was
 * charged by the download itself. `body` is the asset host's own (usually plain-text) answer.
 */
export class DownloadError extends AstorieError {
  readonly status: number;
  readonly url: string;
  readonly body: string;

  constructor(message: string, init: { status: number; url: string; body: string }) {
    super(message);
    this.status = init.status;
    this.url = init.url;
    this.body = init.body;
  }
}

/**
 * `wait()`/`run()` gave up locally. The job was NOT cancelled and may still finish, and may
 * still be charged. Resume with `jobId` (and, for `run()`, `idempotencyKey`).
 */
export class WaitTimeoutError extends AstorieError {
  readonly jobId: string;
  readonly lastStatus: string | undefined;
  readonly timeoutMs: number;
  readonly job: Job | undefined;
  idempotencyKey: string | undefined;

  constructor(jobId: string, lastStatus: string | undefined, timeoutMs: number, job?: Job, idempotencyKey?: string) {
    super(
      `Job ${jobId} did not reach a terminal status within ${timeoutMs}ms ` +
        `(last status: ${lastStatus}). It was not cancelled.`,
    );
    this.jobId = jobId;
    this.lastStatus = lastStatus;
    this.timeoutMs = timeoutMs;
    this.job = job;
    this.idempotencyKey = idempotencyKey;
  }
}

export class WebhookVerificationError extends AstorieError {}

type StatusErrorClass = new (message: string, init: APIStatusErrorInit) => APIStatusError;

// Only codes whose meaning a caller branches on get their own type; the rest keep the status
// type with `code` set. Keep in step with packages/sdk-python/src/astorie_client/_errors.py.
const BY_CODE: Record<string, StatusErrorClass> = {
  insufficient_funds: InsufficientFundsError,
  idempotency_key_conflict: IdempotencyKeyConflictError,
  job_not_cancelable: JobNotCancelableError,
};

const BY_STATUS: Record<number, StatusErrorClass> = {
  400: InvalidRequestError,
  401: AuthenticationError,
  402: PaymentRequiredError,
  403: PermissionDeniedError,
  404: NotFoundError,
  409: ConflictError,
  410: GoneError,
  413: InvalidRequestError,
  415: InvalidRequestError,
  422: InvalidRequestError,
  429: RateLimitError,
};

export function errorClassFor(status: number, code: string | undefined): StatusErrorClass {
  if (status >= 500) return ServerError;
  const byCode = code !== undefined && Object.hasOwn(BY_CODE, code) ? BY_CODE[code] : undefined;
  const byStatus = BY_STATUS[status] ?? APIStatusError;
  return byCode && byCode.prototype instanceof byStatus ? byCode : byStatus;
}
