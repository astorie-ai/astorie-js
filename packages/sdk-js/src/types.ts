// Response shapes from API v0.1 (API_V0_1_OPENAPI.json). All are open: the server may add
// fields and enum values at any time and the client passes them through untouched. Money is an
// exact six-decimal string such as "0.100000"; never convert it to a number.

/** Known values autocomplete; any other string the server sends is still accepted. */
export type OpenString<Known extends string> = Known | (string & {});

export type JobStatus = OpenString<"queued" | "running" | "cancel_requested" | "succeeded" | "failed" | "canceled">;

export interface ErrorDetail {
  field?: string;
  reason?: string;
  [key: string]: unknown;
}

export interface JobError {
  code: OpenString<"invalid_input" | "content_policy" | "timeout" | "generation_failed" | "internal_error" | "queue_expired">;
  message: string;
  /** A NEW job with the same input may succeed. Never an automatic retry of this job. */
  retryable: boolean;
  details: ErrorDetail[];
  [key: string]: unknown;
}

export interface Asset {
  id: string;
  type: OpenString<"image" | "video" | "audio" | "3d" | "world" | "file">;
  mime_type: string;
  url?: string;
  expires_at?: string;
  url_expires_at?: string;
  width?: number;
  height?: number;
  [key: string]: unknown;
}

export interface JobOutput {
  availability: OpenString<"not_ready" | "available" | "expired" | "deleted">;
  assets: Asset[];
  content?: Record<string, unknown>[];
  [key: string]: unknown;
}

export interface JobBilling {
  currency: string;
  state: OpenString<"reserved" | "settling" | "settled" | "released" | "disputed" | "reversed">;
  pricing_mode?: string;
  quote_id?: string | null;
  list_amount?: string;
  discount_percent?: number;
  quoted_amount?: string | null;
  accepted_max_charge_amount: string;
  reserved_amount: string;
  charged_amount: string;
  released_amount: string;
  reversed_amount: string;
  [key: string]: unknown;
}

export interface Job {
  api_version: string;
  object: string;
  id: string;
  account_id: string;
  model: string;
  model_revision?: string;
  sku_id?: string;
  status: JobStatus;
  /** Newer projections have higher versions; status is not monotonic. */
  version: number;
  client_reference_id: string | null;
  webhook_url?: string | null;
  wait_reason: OpenString<"account_capacity" | "provider_capacity" | "recovery"> | null;
  /** Set while the job waits for account capacity; it fails with `queue_expired` after this. */
  waiting_expires_at?: string | null;
  sent_at?: string | null;
  started_at?: string | null;
  completed_at?: string | null;
  cancel_requested_at?: string | null;
  create_request_id?: string | null;
  /** On single-job responses: that response's `X-Request-Id`, not job identity. */
  request_id?: string;
  /** On a 202 cancel: guidance on refund vs charge. Display it; never parse it. */
  message?: string;
  output: JobOutput;
  error: JobError | null;
  billing: JobBilling;
  created_at: string;
  updated_at: string;
  links?: { self: string; cancel: string };
  [key: string]: unknown;
}

export interface Page<T> {
  api_version: string;
  object: string;
  data: T[];
  next_cursor: string | null;
  has_more: boolean;
  [key: string]: unknown;
}

/** One `listModels()` entry: the public catalog fields. */
export interface CatalogModel {
  /** Pass this to `getModel()` and `submit()`. */
  id: string;
  model_revision: string;
  name: string;
  description: string | null;
  type: OpenString<"image" | "video" | "audio" | "3d" | "text" | "world">;
  /** `false`: listed, but not offered. */
  enabled: boolean;
  input_schema: Record<string, unknown> | null;
  output_schema: Record<string, unknown> | null;
  /** `null` when not offered. */
  price: { currency: string; amount: string; unit: string } | null;
  providers?: ModelProvider[];
  [key: string]: unknown;
}

/** `listModels()`: unpaged, at most 200 entries. */
export interface ModelList {
  api_version: string;
  object: string;
  data: CatalogModel[];
  request_id: string;
  [key: string]: unknown;
}

export interface ModelProvider {
  name: string;
  legal_name: string | null;
  reseller: boolean;
  upstream_company: string | null;
  region: string;
  storage_region: string;
  input_retention_days: number | "unknown";
  output_retention_days: number | "unknown";
  used_for_training: OpenString<"yes" | "no" | "unknown">;
  note: string | null;
  source_urls: string[];
  checked_on: string;
  [key: string]: unknown;
}

/** The `model` of `getModel()`: the pinned capability contract. */
export interface Model {
  id: string;
  model_revision?: string;
  sku_id?: string | null;
  media_type?: string;
  status?: string;
  input_schema?: Record<string, unknown>;
  output_count?: number;
  pricing?: Record<string, unknown>;
  policy_version?: string;
  providers?: ModelProvider[];
  [key: string]: unknown;
}

export interface ModelCapabilities {
  api_version: string;
  object: string;
  model: Model;
  [key: string]: unknown;
}

export interface Quote {
  api_version: string;
  object: string;
  id: string;
  status: string;
  model: string;
  currency: string;
  list_amount?: string;
  discount_percent?: number;
  quoted_amount: string;
  max_charge_amount: string;
  expires_at: string;
  consumed_by_job_id: string | null;
  [key: string]: unknown;
}

export interface Balance {
  api_version: string;
  object: string;
  currency: string;
  /** The only spendable amount. */
  available_amount: string;
  reserved_amount: string;
  /** Includes money committed to pending jobs; not "available to spend". */
  total_usable_amount: string;
  frozen_amount: string;
  debt_amount: string;
  [key: string]: unknown;
}

export interface Account {
  api_version: string;
  object: string;
  id: string;
  status: string;
  [key: string]: unknown;
}

export interface LedgerPage {
  api_version: string;
  object: string;
  data: Record<string, unknown>[];
  snapshot_seq?: number;
  next_after_seq?: number;
  has_more: boolean;
  [key: string]: unknown;
}

export interface UsageRow {
  date: string;
  model: string;
  api_key_id: string;
  api_key_name: string;
  api_key_last_four: string;
  api_key_revoked: boolean;
  jobs: number;
  spend: string;
  [key: string]: unknown;
}

export interface UsageReport {
  api_version: string;
  object: string;
  start: string;
  end: string;
  currency: string;
  snapshot_seq?: number;
  total_spend: string;
  total_jobs: number;
  data: UsageRow[];
  [key: string]: unknown;
}

/**
 * What `submit()` and `run()` resolve to: the job and the `Idempotency-Key` that created it.
 * Keep the key to recover an uncertain submit without buying twice.
 */
export interface Submission {
  job: Job;
  idempotencyKey: string;
  /**
   * True when the server answered from an earlier submit with the same key
   * (`X-Idempotent-Replay: true`): no new job was created and nothing new was charged.
   */
  replayed: boolean;
}

/** `POST /v1/files`: an allocation, not proof that bytes were uploaded. */
export interface InputFileUpload {
  api_version: string;
  object: string;
  /** Use as `{ file_id }` in a job's `input` once the bytes are uploaded. */
  file_id: string;
  status: string;
  /** Presigned PUT straight to object storage; send exactly these headers. */
  upload: { method: string; url: string; headers: Record<string, string>; expires_at: string };
  retention_days_after_upload: number;
  provider_fetch_url_ttl_seconds: number;
  [key: string]: unknown;
}

/** What `createFile()` and `uploadFile()` resolve to. */
export interface FileAllocation {
  file: InputFileUpload;
  /** Reuse to recover an uncertain upload without allocating a second file. */
  idempotencyKey: string;
  /** True when the server answered from an earlier allocation with the same key. */
  replayed: boolean;
}

/**
 * Job statuses after which execution never changes (settlement and result availability still
 * can). A test checks this against the contract OpenAPI.
 */
export const TERMINAL_STATUSES: ReadonlySet<string> = new Set(["succeeded", "failed", "canceled"]);
