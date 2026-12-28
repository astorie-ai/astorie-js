import {
  APIConnectionError,
  APITimeoutError,
  AstorieError,
  DownloadError,
  JobNotCancelableError,
  UploadError,
  WaitTimeoutError,
  errorClassFor,
  type APIStatusError,
} from "./errors";
import {
  TERMINAL_STATUSES,
  type Account,
  type Asset,
  type Balance,
  type ErrorDetail,
  type FileAllocation,
  type InputFileUpload,
  type Job,
  type LedgerPage,
  type ModelCapabilities,
  type ModelList,
  type Page,
  type Quote,
  type Submission,
  type UsageReport,
} from "./types";
import { VERSION } from "./version";

const DEFAULT_TIMEOUT_MS = 60_000;
/** A fetch timeout covers the whole body transfer, so uploads get their own, longer budget. */
const DEFAULT_UPLOAD_TIMEOUT_MS = 600_000;
/** API v0.1 section 7: at most three transient retries. */
const DEFAULT_MAX_RETRIES = 3;
const MAX_BACKOFF_MS = 8_000;
const MAX_RETRY_AFTER_MS = 60_000;
/** Job statuses showing a cancel was recorded; see `cancel()`. */
const CANCEL_TOOK_EFFECT = new Set(["cancel_requested", "canceled"]);
/** Statuses retried when the response carries no `error.retryable` flag (e.g. a proxy page). */
const FALLBACK_RETRY_STATUSES = new Set([429, 500, 502, 503, 504]);

/**
 * Returns the auth headers for each request. The extension point for account authorization
 * later; the default sends `Authorization: Bearer <apiKey>`.
 */
export type AuthHook = () => Record<string, string> | Promise<Record<string, string>>;

export interface ClientOptions {
  /** Defaults to `process.env.ASTORIE_API_KEY`. Not needed when `auth` is given. */
  apiKey?: string;
  /** Defaults to `process.env.ASTORIE_BASE_URL`. No built-in default until the endpoint is announced. */
  baseURL?: string;
  /** Per-request timeout. Default 60 000 ms. */
  timeoutMs?: number;
  /**
   * Timeout for each storage transfer, body included: the PUT of `uploadFile()` and the GET of
   * `downloadAsset()`. Default 600 000 ms; raise it for large files on slow links. `timeoutMs`
   * still bounds the API calls.
   */
  uploadTimeoutMs?: number;
  /** Transient retries (network, timeouts, server-flagged retryable errors). Default 3. */
  maxRetries?: number;
  /** Replaces API-key auth. */
  auth?: AuthHook;
  /** Custom fetch, e.g. for proxies. Defaults to the global `fetch`. */
  fetch?: typeof fetch;
  /** @internal Base for exponential backoff; tests set 0. */
  retryBaseDelayMs?: number;
  /** @internal Sleep hook; tests record delays without waiting. */
  sleep?: (ms: number) => Promise<void>;
  userAgent?: string;
}

export interface SubmitOptions {
  /** Your spending ceiling as a decimal string, e.g. "1.000000". Omit only when your account or key has a standing per-request limit. */
  maxChargeAmount?: string;
  /** Reuse to recover an uncertain submit. Generated when omitted and returned either way. */
  idempotencyKey?: string;
  quoteId?: string;
  pricingMode?: string;
  capabilityVersion?: string;
  clientReferenceId?: string;
  webhookUrl?: string;
}

export interface WaitOptions {
  /** Give up locally after this long. Default 600 000 ms. The job is NOT cancelled. */
  timeoutMs?: number;
  /** First delay between polls. Default 1 000 ms; grows with backoff and jitter. */
  pollIntervalMs?: number;
  /** Upper bound for the poll delay. Default 10 000 ms. */
  maxPollIntervalMs?: number;
}

export type RunOptions = Omit<SubmitOptions, "pricingMode" | "capabilityVersion"> & WaitOptions;

export interface FileOptions {
  filename: string;
  /** Sent as `mime_type` and as the upload's `Content-Type`; the SDK does not guess it. */
  mimeType: string;
  /** Reuse to recover an uncertain upload. Generated when omitted and returned either way. */
  idempotencyKey?: string;
  /** Overrides the client's `uploadTimeoutMs` for this upload's storage PUT. */
  timeoutMs?: number;
}

interface ApiRequest {
  method: "GET" | "POST";
  path: string;
  query?: Record<string, string | number | undefined>;
  body?: Record<string, unknown>;
  idempotencyKey?: string;
}

/**
 * Client for the Astorie public API (`/v1`).
 *
 * A thin wrapper: it sends requests reliably and returns what the server says. It never computes
 * prices, re-maps job states or decides billing, and it never creates a new job on its own after
 * a failure.
 */
export class Astorie {
  readonly #baseURL: string;
  readonly #auth: AuthHook;
  readonly #timeoutMs: number;
  readonly #uploadTimeoutMs: number;
  readonly #maxRetries: number;
  readonly #fetch: typeof fetch;
  readonly #retryBaseDelayMs: number;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #userAgent: string;

  constructor(options: ClientOptions = {}) {
    const env = typeof process !== "undefined" ? process.env : {};
    let auth = options.auth;
    if (!auth) {
      const apiKey = options.apiKey ?? env.ASTORIE_API_KEY;
      if (!apiKey) throw new AstorieError("No API key: pass apiKey or set ASTORIE_API_KEY.");
      auth = () => ({ Authorization: `Bearer ${apiKey}` });
    }
    const baseURL = options.baseURL ?? env.ASTORIE_BASE_URL;
    if (!baseURL) throw new AstorieError("No base URL: pass baseURL or set ASTORIE_BASE_URL.");
    const fetchImpl = options.fetch ?? globalThis.fetch;
    if (!fetchImpl) throw new AstorieError("No fetch implementation available; pass options.fetch.");
    const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    if (maxRetries < 0) throw new RangeError("maxRetries must be >= 0");

    this.#baseURL = baseURL.replace(/\/+$/, "");
    this.#auth = auth;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#uploadTimeoutMs = options.uploadTimeoutMs ?? DEFAULT_UPLOAD_TIMEOUT_MS;
    this.#maxRetries = maxRetries;
    this.#fetch = fetchImpl;
    this.#retryBaseDelayMs = options.retryBaseDelayMs ?? 500;
    this.#sleep = options.sleep ?? sleep;
    this.#userAgent = options.userAgent ?? `astorie-js/${VERSION}`;
  }

  // -- models and quotes --------------------------------------------------------------------

  /** The public catalog, unpaged (at most 200). Entries with `enabled: false` are not offered. */
  listModels(): Promise<ModelList> {
    return this.#send({ method: "GET", path: "/v1/models" });
  }

  /**
   * Capabilities for `model`: the exact ID from `listModels()`, the same value `submit()` takes.
   * Sent as `GET /v1/capabilities?model=...`; no slug is derived.
   */
  async getModel(model: string): Promise<ModelCapabilities> {
    if (typeof model !== "string" || model === "") throw new AstorieError(`Invalid model: ${JSON.stringify(model)}`);
    return this.#send({ method: "GET", path: "/v1/capabilities", query: { model } });
  }

  /** Optional price preview. Reserves no money. */
  quote(
    model: string,
    input: Record<string, unknown>,
    options: { fundingSource?: string; capabilityVersion?: string } = {},
  ): Promise<Quote> {
    return this.#send({
      method: "POST",
      path: "/v1/quotes",
      body: compact({
        model,
        input,
        funding_source: options.fundingSource ?? "api_wallet",
        capability_version: options.capabilityVersion,
      }),
    });
  }

  getQuote(quoteId: string): Promise<Quote> {
    return this.#send({ method: "GET", path: `/v1/quotes/${segment(quoteId, "quoteId")}` });
  }

  // -- jobs ---------------------------------------------------------------------------------

  /**
   * Start one paid job. Every retry reuses one `Idempotency-Key`; it is returned on success and
   * carried by every error, so an uncertain outcome can be recovered without buying twice.
   */
  async submit(model: string, input: Record<string, unknown>, options: SubmitOptions = {}): Promise<Submission> {
    const idempotencyKey = options.idempotencyKey ?? globalThis.crypto.randomUUID();
    const { body: job, headers } = await this.#exchange<Job>({
      method: "POST",
      path: "/v1/jobs",
      idempotencyKey,
      body: compact({
        model,
        input,
        max_charge_amount: money(options.maxChargeAmount, "maxChargeAmount"),
        quote_id: options.quoteId,
        pricing_mode: options.pricingMode,
        capability_version: options.capabilityVersion,
        client_reference_id: options.clientReferenceId,
        webhook_url: options.webhookUrl,
      }),
    });
    return { job, idempotencyKey, replayed: headers.get("x-idempotent-replay") === "true" };
  }

  getJob(jobId: string): Promise<Job> {
    return this.#send({ method: "GET", path: `/v1/jobs/${segment(jobId, "jobId")}` });
  }

  listJobs(options: { limit?: number; cursor?: string } = {}): Promise<Page<Job>> {
    return this.#send({ method: "GET", path: "/v1/jobs", query: { limit: options.limit, cursor: options.cursor } });
  }

  /**
   * Record cancellation intent. Resolves with the job: `cancel_requested` is not cancelled, so
   * read the outcome with `wait()`. Throws `JobNotCancelableError` if the job already succeeded
   * or failed.
   */
  async cancel(jobId: string): Promise<Job> {
    try {
      return await this.#send({ method: "POST", path: `/v1/jobs/${segment(jobId, "jobId")}/cancel` });
    } catch (error) {
      if (!(error instanceof JobNotCancelableError)) throw error;
      // Cancel carries no Idempotency-Key. If an earlier attempt landed but its response was lost,
      // the retry can get 409; the job then reads cancel_requested/canceled and the cancel held.
      const job = await this.getJob(jobId).catch(() => undefined);
      if (job && CANCEL_TOOK_EFFECT.has(job.status)) return job;
      throw error;
    }
  }

  /**
   * Poll until the job's execution status is terminal and resolve with it, failed jobs included.
   * On local timeout throws `WaitTimeoutError`; the job is NOT cancelled.
   */
  async wait(jobId: string, options: WaitOptions = {}): Promise<Job> {
    const timeoutMs = options.timeoutMs ?? 600_000;
    let interval = options.pollIntervalMs ?? 1_000;
    const maxInterval = Math.max(options.maxPollIntervalMs ?? 10_000, interval);
    const deadline = Date.now() + timeoutMs;
    let latest: Job | undefined;
    for (;;) {
      const job = await this.getJob(jobId);
      // API v0.1 section 5: clients ignore lower versions.
      if (!latest || !(job.version < latest.version)) latest = job;
      if (TERMINAL_STATUSES.has(latest.status)) return latest;
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new WaitTimeoutError(jobId, latest.status, timeoutMs, latest);
      await this.#sleep(Math.max(0, Math.min(interval * (0.8 + Math.random() * 0.2), remaining)));
      interval = Math.min(interval * 1.5, maxInterval);
    }
  }

  /** `submit()` then `wait()` on the same job and key. Creates no extra work. */
  async run(model: string, input: Record<string, unknown>, options: RunOptions = {}): Promise<Submission> {
    const { timeoutMs, pollIntervalMs, maxPollIntervalMs, ...submitOptions } = options;
    const submission = await this.submit(model, input, submitOptions);
    try {
      const job = await this.wait(
        submission.job.id,
        compact({ timeoutMs, pollIntervalMs, maxPollIntervalMs }) as WaitOptions,
      );
      return { ...submission, job };
    } catch (error) {
      if (error instanceof WaitTimeoutError) error.idempotencyKey = submission.idempotencyKey;
      throw error;
    }
  }

  // -- input files --------------------------------------------------------------------------

  /** Allocate an input file and its presigned upload URL. Uploads no bytes; see `uploadFile()`. */
  async createFile(options: FileOptions & { sizeBytes: number }): Promise<FileAllocation> {
    const idempotencyKey = options.idempotencyKey ?? globalThis.crypto.randomUUID();
    const { body, headers } = await this.#exchange<InputFileUpload>({
      method: "POST",
      path: "/v1/files",
      idempotencyKey,
      body: { filename: options.filename, mime_type: options.mimeType, size_bytes: options.sizeBytes },
    });
    return { file: body, idempotencyKey, replayed: headers.get("x-idempotent-replay") === "true" };
  }

  /**
   * Allocate an input file, then PUT `data` straight to object storage with the returned headers.
   * Resolves once storage has the bytes; use `{ file_id: result.file.file_id }` in a job's input.
   * The upload is write-once: a 412 after an earlier attempt of this call, or on a replayed
   * allocation, means the bytes are already there. Your API key is never sent to storage.
   * Each PUT attempt may take up to `uploadTimeoutMs` (default 10 minutes), body included.
   */
  async uploadFile(data: Uint8Array | ArrayBuffer | Blob, options: FileOptions): Promise<FileAllocation> {
    const sizeBytes = data instanceof Blob ? data.size : data.byteLength;
    const putTimeoutMs = options.timeoutMs ?? this.#uploadTimeoutMs;
    // fetch accepts any Uint8Array (a Node Buffer included); TS only types ArrayBuffer-backed ones.
    const body = data as Blob | ArrayBuffer | Uint8Array<ArrayBuffer>;
    const allocation = await this.createFile({ ...options, sizeBytes });
    const { file_id: fileId, upload } = allocation.file;
    const fail = (message: string, status: number, body: string) =>
      new UploadError(message, { status, fileId, idempotencyKey: allocation.idempotencyKey, body });

    for (let attempt = 0; ; attempt++) {
      let error: AstorieError;
      try {
        const response = await this.#fetch(upload.url, {
          method: upload.method,
          headers: upload.headers,
          body,
          signal: AbortSignal.timeout(putTimeoutMs),
        });
        if (response.ok) return allocation;
        const text = await response.text();
        if (response.status === 412 && (attempt > 0 || allocation.replayed)) return allocation;
        error = fail(`Upload of ${fileId} failed with HTTP ${response.status}`, response.status, text);
        if (!FALLBACK_RETRY_STATUSES.has(response.status)) throw error;
      } catch (cause) {
        if (cause instanceof AstorieError) throw cause;
        const message = cause instanceof Error ? cause.message : String(cause);
        const options = { idempotencyKey: allocation.idempotencyKey, cause };
        error = isTimeout(cause)
          ? new APITimeoutError(`Upload timed out: ${message}`, options)
          : new APIConnectionError(`Connection error during upload: ${message}`, options);
      }
      if (attempt >= this.#maxRetries) throw error;
      await this.#sleep(this.#retryDelayMs(error, attempt, undefined));
    }
  }

  // -- results ------------------------------------------------------------------------------

  /**
   * Fetch a result asset's bytes from its `url` (pass the asset from `job.output.assets`, or the
   * URL itself). Result URLs need no credentials, so your API key is never sent to the asset
   * host. Network errors, 429 and 5xx are retried; anything else throws `DownloadError`. Each
   * attempt may take up to `uploadTimeoutMs` (default 10 minutes), or `options.timeoutMs`.
   */
  async downloadAsset(asset: Asset | string, options: { timeoutMs?: number } = {}): Promise<Uint8Array> {
    const url = typeof asset === "string" ? asset : asset.url;
    if (!url) throw new AstorieError("This asset has no url (expired or not available); read the job again.");
    const getTimeoutMs = options.timeoutMs ?? this.#uploadTimeoutMs;
    for (let attempt = 0; ; attempt++) {
      let error: AstorieError;
      try {
        const response = await this.#fetch(url, { method: "GET", signal: AbortSignal.timeout(getTimeoutMs) });
        if (response.ok) return new Uint8Array(await response.arrayBuffer());
        error = new DownloadError(`Download failed with HTTP ${response.status}`, {
          status: response.status,
          url,
          body: await response.text(),
        });
        if (!FALLBACK_RETRY_STATUSES.has(response.status)) throw error;
      } catch (cause) {
        if (cause instanceof AstorieError) throw cause;
        const message = cause instanceof Error ? cause.message : String(cause);
        error = isTimeout(cause)
          ? new APITimeoutError(`Download timed out: ${message}`, { cause })
          : new APIConnectionError(`Connection error during download: ${message}`, { cause });
      }
      if (attempt >= this.#maxRetries) throw error;
      await this.#sleep(this.#retryDelayMs(error, attempt, undefined));
    }
  }

  // -- account ------------------------------------------------------------------------------

  getAccount(): Promise<Account> {
    return this.#send({ method: "GET", path: "/v1/account" });
  }

  getBalance(): Promise<Balance> {
    return this.#send({ method: "GET", path: "/v1/balance" });
  }

  listLedger(options: { afterSeq?: number; throughSeq?: number; limit?: number } = {}): Promise<LedgerPage> {
    return this.#send({
      method: "GET",
      path: "/v1/ledger",
      query: { after_seq: options.afterSeq, through_seq: options.throughSeq, limit: options.limit },
    });
  }

  getUsage(options: { start?: string; end?: string } = {}): Promise<UsageReport> {
    return this.#send({ method: "GET", path: "/v1/usage", query: { start: options.start, end: options.end } });
  }

  // -- transport ----------------------------------------------------------------------------

  async #send<T>(request: ApiRequest): Promise<T> {
    return (await this.#exchange<T>(request)).body;
  }

  async #exchange<T>(request: ApiRequest): Promise<{ body: T; headers: Headers }> {
    const url = new URL(this.#baseURL + request.path);
    for (const [key, value] of Object.entries(request.query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    const headers: Record<string, string> = {
      Accept: "application/json",
      "User-Agent": this.#userAgent,
      ...(await this.#auth()),
    };
    if (request.body !== undefined) headers["Content-Type"] = "application/json";
    if (request.idempotencyKey !== undefined) headers["Idempotency-Key"] = request.idempotencyKey;
    const payload = request.body === undefined ? undefined : JSON.stringify(request.body);

    for (let attempt = 0; ; attempt++) {
      let error: AstorieError;
      let headerRetryAfter: number | undefined;
      try {
        const response = await this.#fetch(url, {
          method: request.method,
          headers,
          ...(payload === undefined ? {} : { body: payload }),
          signal: AbortSignal.timeout(this.#timeoutMs),
        });
        const body = await parseBody(response);
        if (response.ok) return { body: body as T, headers: response.headers };
        error = statusError(response, body, request.idempotencyKey);
        headerRetryAfter = parseRetryAfter(response.headers.get("retry-after"));
      } catch (cause) {
        if (cause instanceof AstorieError) throw cause;
        const message = cause instanceof Error ? cause.message : String(cause);
        const options = { idempotencyKey: request.idempotencyKey, cause };
        error = isTimeout(cause)
          ? new APITimeoutError(`Request timed out: ${message}`, options)
          : new APIConnectionError(`Connection error: ${message}`, options);
      }

      if (attempt >= this.#maxRetries || !shouldRetry(error)) throw error;
      await this.#sleep(this.#retryDelayMs(error, attempt, headerRetryAfter));
    }
  }

  /** `Retry-After` header, else the body's `retry_after_seconds`, else backoff with jitter. */
  #retryDelayMs(error: AstorieError, attempt: number, headerRetryAfter: number | undefined): number {
    const hinted = headerRetryAfter ?? (isStatusError(error) ? error.retryAfterSeconds : undefined);
    if (hinted !== undefined) return Math.min(hinted * 1000, MAX_RETRY_AFTER_MS);
    const delay = Math.min(this.#retryBaseDelayMs * 2 ** attempt, MAX_BACKOFF_MS);
    return delay * (0.5 + Math.random() * 0.5);
  }
}

/** The server's `retryable` flag decides; the status code only when there is none. */
function shouldRetry(error: AstorieError): boolean {
  if (error instanceof APIConnectionError) return true;
  if (isStatusError(error)) return error.retryable ?? FALLBACK_RETRY_STATUSES.has(error.status);
  return false;
}

function isStatusError(error: AstorieError): error is APIStatusError {
  return "status" in error && typeof (error as APIStatusError).status === "number";
}

/** Percent-encode one path segment. Model IDs contain "/" and must stay one segment. */
function segment(value: string, name: string): string {
  if (typeof value !== "string" || value === "" || value === "." || value === "..") {
    throw new AstorieError(`Invalid ${name}: ${JSON.stringify(value)}`);
  }
  return encodeURIComponent(value);
}

/** Money crosses the wire as an exact decimal string. Refuse numbers rather than round. */
function money(value: string | undefined, name: string): string | undefined {
  if (value !== undefined && typeof value !== "string") {
    throw new TypeError(`${name} must be a decimal string such as "1.000000", not ${typeof value}`);
  }
  return value;
}

function compact(fields: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function parseBody(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function statusError(response: Response, body: unknown, idempotencyKey: string | undefined): APIStatusError {
  const envelope = isRecord(body) ? body : {};
  const info = isRecord(envelope.error) ? envelope.error : {};
  const str = (value: unknown) => (typeof value === "string" ? value : undefined);
  const code = str(info.code);
  const bodyRetryAfter = typeof info.retry_after_seconds === "number" ? Math.max(info.retry_after_seconds, 0) : undefined;
  const ErrorClass = errorClassFor(response.status, code);
  return new ErrorClass(str(info.message) ?? `HTTP ${response.status}`, {
    status: response.status,
    code,
    retryable: typeof info.retryable === "boolean" ? info.retryable : undefined,
    details: Array.isArray(info.details) ? (info.details as ErrorDetail[]) : [],
    requestId: str(envelope.request_id) ?? response.headers.get("x-request-id") ?? undefined,
    jobId: str(envelope.job_id),
    retryAfterSeconds: bodyRetryAfter ?? parseRetryAfter(response.headers.get("retry-after")),
    body,
    idempotencyKey,
  });
}

function parseRetryAfter(value: string | null): number | undefined {
  if (value === null) return undefined;
  const seconds = Number(value);
  // HTTP-date form falls back to the body hint or backoff.
  return Number.isFinite(seconds) ? Math.max(seconds, 0) : undefined;
}

function isTimeout(cause: unknown): boolean {
  return cause instanceof Error && (cause.name === "TimeoutError" || cause.name === "AbortError");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
