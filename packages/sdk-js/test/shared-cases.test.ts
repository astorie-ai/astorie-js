// Runs every case in packages/sdk-fixtures/cases.json. packages/sdk-python runs the same file.
import { describe, expect, it } from "vitest";

import * as sdk from "../src/index";
import { Astorie, AstorieError, TERMINAL_STATUSES, type FileAllocation, type Submission } from "../src/index";
import { CASES, OPENAPI, Script, type Case } from "./fixtures";

const API_KEY = "test-key-not-real";
const API_HOST = "sdk-test.invalid";

function assertSubset(actual: unknown, expected: unknown, path = "$"): void {
  if (Array.isArray(expected)) {
    expect(Array.isArray(actual), `${path}: expected array`).toBe(true);
    const list = actual as unknown[];
    expect(list.length, `${path}: too short`).toBeGreaterThanOrEqual(expected.length);
    expected.forEach((v, i) => assertSubset(list[i], v, `${path}[${i}]`));
  } else if (expected && typeof expected === "object") {
    expect(actual !== null && typeof actual === "object", `${path}: expected object`).toBe(true);
    const record = actual as Record<string, unknown>;
    for (const [k, v] of Object.entries(expected)) {
      expect(k in record, `${path}.${k}: missing`).toBe(true);
      assertSubset(record[k], v, `${path}.${k}`);
    }
  } else {
    expect(actual, path).toEqual(expected);
  }
}

function invoke(client: Astorie, call: Case["call"]): Promise<unknown> {
  const str = (key: string) => call[key] as string;
  const num = (key: string) => call[key] as number | undefined;
  const obj = (key: string) => call[key] as Record<string, unknown>;
  const opt = <T>(value: T | undefined) => value;
  const submitOptions = Object.fromEntries(
    Object.entries({
      maxChargeAmount: opt(call.max_charge_amount as string | undefined),
      idempotencyKey: opt(call.idempotency_key as string | undefined),
      quoteId: opt(call.quote_id as string | undefined),
      clientReferenceId: opt(call.client_reference_id as string | undefined),
    }).filter(([, v]) => v !== undefined),
  );
  const waitOptions = { timeoutMs: num("timeout_ms")!, pollIntervalMs: num("poll_interval_ms")! };
  const pick = (keys: Record<string, string>) =>
    Object.fromEntries(Object.entries(keys).flatMap(([to, from]) => (call[from] === undefined ? [] : [[to, call[from]]])));
  switch (call.op) {
    case "quote":
      return client.quote(str("model"), obj("input"));
    case "submit":
      return client.submit(str("model"), obj("input"), submitOptions);
    case "run":
      return client.run(str("model"), obj("input"), { ...submitOptions, ...waitOptions });
    case "wait":
      return client.wait(str("job_id"), waitOptions);
    case "get_job":
      return client.getJob(str("job_id"));
    case "cancel":
      return client.cancel(str("job_id"));
    case "get_model":
      return client.getModel(str("model"));
    case "get_quote":
      return client.getQuote(str("quote_id"));
    case "list_jobs":
      return client.listJobs(pick({ limit: "limit", cursor: "cursor" }));
    case "list_ledger":
      return client.listLedger(pick({ afterSeq: "after_seq", throughSeq: "through_seq", limit: "limit" }));
    case "list_models":
      return client.listModels();
    case "get_account":
      return client.getAccount();
    case "get_usage":
      return client.getUsage(pick({ start: "start", end: "end" }));
    case "get_balance":
      return client.getBalance();
    case "create_file":
      return client.createFile({
        filename: str("filename"),
        mimeType: str("mime_type"),
        sizeBytes: num("size_bytes")!,
        ...pick({ idempotencyKey: "idempotency_key" }),
      });
    case "download_asset":
      return client.downloadAsset(str("url")).then((bytes) => ({ bytes: bytes.byteLength }));
    case "upload_file":
      return client.uploadFile(new Uint8Array(num("data_bytes")!), {
        filename: str("filename"),
        mimeType: str("mime_type"),
        ...pick({ idempotencyKey: "idempotency_key" }),
      });
    default:
      throw new Error(`unknown op ${call.op}`);
  }
}

// Shared-case field names are snake_case (the wire); JS errors expose camelCase.
const ERROR_FIELDS: Record<string, string> = {
  status: "status",
  code: "code",
  retryable: "retryable",
  request_id: "requestId",
  job_id: "jobId",
  last_status: "lastStatus",
  file_id: "fileId",
};

describe("shared cases", () => {
  it.each(CASES.map((c) => [c.id, c] as const))("%s", async (_id, testCase) => {
    const script = new Script(testCase.responses, testCase.repeat_last ?? false);
    const client = new Astorie({
      apiKey: API_KEY,
      baseURL: "http://sdk-test.invalid",
      fetch: script.fetch,
      sleep: script.sleep,
      retryBaseDelayMs: 0,
      ...(testCase.client?.max_retries === undefined ? {} : { maxRetries: testCase.client.max_retries }),
    });
    const want = testCase.expect;

    let result: unknown;
    let error: unknown;
    try {
      result = await invoke(client, testCase.call);
    } catch (e) {
      if (!(e instanceof AstorieError)) throw e;
      error = e;
    }

    // API requests are "METHOD /path"; anything else (the storage PUT) is "METHOD host/path".
    const seen = script.seen.map((r) => `${r.method} ${r.host === API_HOST ? "" : r.host}${r.rawPath}`);
    const api = script.seen.filter((r) => r.host === API_HOST);
    const storage = script.seen.filter((r) => r.host !== API_HOST);
    if (want.requests) expect(seen).toEqual(want.requests);
    if (want.only_requests) {
      expect(seen.length).toBeGreaterThan(0);
      for (const s of seen) expect(want.only_requests).toContain(s);
    }
    if (want.first_request) expect(seen[0]).toBe(want.first_request);
    if (want.post_count !== undefined) expect(seen.filter((s) => s.startsWith("POST ")).length).toBe(want.post_count);
    if (want.query) expect(script.seen[0]!.query).toEqual(want.query);
    for (const r of api) expect(r.headers.get("authorization")).toBe(`Bearer ${API_KEY}`);
    for (const r of storage) expect(r.headers.get("authorization"), "API key sent to storage").toBeNull();
    const put = want.storage_put as { headers: Record<string, string>; body_bytes: number } | undefined;
    if (put) {
      expect(storage.length).toBeGreaterThan(0);
      for (const r of storage) {
        for (const [k, v] of Object.entries(put.headers)) expect(r.headers.get(k), k).toBe(v);
        expect(r.bodyBytes).toBe(put.body_bytes);
      }
    }

    const keys = api.map((r) => r.headers.get("idempotency-key"));
    if (want.same_idempotency_key) {
      expect(keys[0]).toBeTruthy();
      for (const k of keys) expect(k).toBe(keys[0]);
    }
    if (want.idempotency_key_equals) for (const k of keys) expect(k).toBe(want.idempotency_key_equals);
    if (want.no_idempotency_key) for (const k of keys) expect(k).toBeNull();
    const firstBody = () => JSON.parse(script.seen[0]!.body!) as Record<string, unknown>;
    if (want.request_body) assertSubset(firstBody(), want.request_body);
    for (const field of (want.request_body_omits as string[] | undefined) ?? []) expect(firstBody()).not.toHaveProperty(field);
    for (const ms of (want.sleeps_ms_include as number[] | undefined) ?? []) expect(script.sleepsMs).toContain(ms);

    if (want.error) {
      expect(error, `expected ${want.error.type}, got ${JSON.stringify(result)}`).toBeDefined();
      const e = error as Error & Record<string, unknown>;
      expect(e.constructor.name).toBe(want.error.type);
      expect(e.name).toBe(want.error.type);
      for (const base of want.error.base_types ?? []) {
        expect(e).toBeInstanceOf((sdk as unknown as Record<string, new (...args: never[]) => unknown>)[base]);
      }
      for (const [field, prop] of Object.entries(ERROR_FIELDS)) {
        if (field in want.error) expect(e[prop], field).toEqual(want.error[field]);
      }
      if (want.error.carries_idempotency_key) expect(e.idempotencyKey).toBe(keys[0]);
      return;
    }

    expect(error).toBeUndefined();
    if (testCase.call.op === "submit" || testCase.call.op === "run") {
      const submission = result as Submission;
      if (want.result_returns_sent_idempotency_key) expect(submission.idempotencyKey).toBe(keys[0]);
      result = { job: submission.job, idempotency_key: submission.idempotencyKey, replayed: submission.replayed };
    }
    if (testCase.call.op === "create_file" || testCase.call.op === "upload_file") {
      const allocation = result as FileAllocation;
      if (want.result_returns_sent_idempotency_key) expect(allocation.idempotencyKey).toBe(keys[0]);
      result = { file: allocation.file, idempotency_key: allocation.idempotencyKey, replayed: allocation.replayed };
    }
    if (want.result) assertSubset(result, want.result);
  });
});

describe("contract checks", () => {
  it("terminal statuses are the contract's final job statuses", () => {
    // Job, JobResponse and JobCancelAccepted all take their fields from JobFields.
    const statuses = new Set(OPENAPI.components.schemas.JobFields!.properties.status!.enum);
    for (const s of TERMINAL_STATUSES) expect(statuses.has(s)).toBe(true);
    expect([...statuses].filter((s) => !TERMINAL_STATUSES.has(s)).sort()).toEqual(["cancel_requested", "queued", "running"]);
  });

  it("every error status the contract declares has a type", async () => {
    const { errorClassFor } = await import("../src/errors");
    const statuses = new Set<number>();
    for (const path of Object.values(OPENAPI.paths)) {
      for (const op of Object.values(path)) {
        for (const code of Object.keys(op.responses ?? {})) if (/^\d+$/.test(code) && Number(code) >= 400) statuses.add(Number(code));
      }
    }
    for (const status of statuses) expect(errorClassFor(status, undefined), String(status)).not.toBe(sdk.APIStatusError);
  });
});
