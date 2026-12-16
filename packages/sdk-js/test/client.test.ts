// JS-specific behaviour the shared table cannot express.
import { afterEach, describe, expect, it, vi } from "vitest";

import * as sdk from "../src/index";
import { APIStatusError, APITimeoutError, Astorie, AstorieError } from "../src/index";

const JOB = { object: "job", id: "job_1", status: "queued", version: 1 };

function client(handler: (url: URL, init: RequestInit) => Response | Promise<Response>, options: sdk.ClientOptions = {}) {
  return new Astorie({
    apiKey: "test-key-not-real",
    baseURL: "http://sdk-test.invalid/",
    retryBaseDelayMs: 0,
    fetch: async (input, init) => handler(new URL(String(input)), init ?? {}),
    ...options,
  });
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("Astorie", () => {
  it("gives each submit a fresh key and returns it", async () => {
    const keys: (string | null)[] = [];
    const c = client((_url, init) => {
      keys.push(new Headers(init.headers).get("idempotency-key"));
      return json(JOB, 202);
    });
    const first = await c.submit("demo/image-v1", { prompt: "a" }, { maxChargeAmount: "1.000000" });
    const second = await c.submit("demo/image-v1", { prompt: "a" }, { maxChargeAmount: "1.000000" });
    expect(first.idempotencyKey).toBe(keys[0]);
    expect(second.idempotencyKey).toBe(keys[1]);
    expect(keys[0]).not.toBe(keys[1]);
  });

  it("identifies itself as astorie-js by default and as the given userAgent otherwise", async () => {
    const agents: (string | null)[] = [];
    const record = (_url: URL, init: RequestInit) => {
      agents.push(new Headers(init.headers).get("user-agent"));
      return json({});
    };
    await client(record).getBalance();
    await client(record, { userAgent: `astorie-cli/${sdk.VERSION}` }).getBalance();
    expect(agents).toEqual([`astorie-js/${sdk.VERSION}`, `astorie-cli/${sdk.VERSION}`]);
  });

  it("refuses numeric money", async () => {
    const c = client(() => json(JOB, 202));
    await expect(
      c.submit("demo/image-v1", { prompt: "a" }, { maxChargeAmount: 0.1 as unknown as string }),
    ).rejects.toThrow(TypeError);
  });

  it("normalises a trailing slash in baseURL", async () => {
    const paths: string[] = [];
    await client((url) => {
      paths.push(url.pathname);
      return json({});
    }).getBalance();
    expect(paths).toEqual(["/v1/balance"]);
  });

  it("lets an auth hook replace the API key", async () => {
    vi.stubEnv("ASTORIE_API_KEY", "");
    const seen: (string | null)[] = [];
    await new Astorie({
      baseURL: "http://sdk-test.invalid",
      auth: async () => ({ Authorization: "Bearer from-hook" }),
      fetch: async (_input, init) => {
        seen.push(new Headers(init?.headers).get("authorization"));
        return json({});
      },
    }).getAccount();
    expect(seen).toEqual(["Bearer from-hook"]);
  });

  it("fails fast without configuration", () => {
    vi.stubEnv("ASTORIE_API_KEY", "");
    vi.stubEnv("ASTORIE_BASE_URL", "");
    expect(() => new Astorie({ baseURL: "http://sdk-test.invalid" })).toThrow(/API key/);
    expect(() => new Astorie({ apiKey: "test-key-not-real" })).toThrow(/base URL/);
  });

  it("reads the environment and never exposes the key", () => {
    vi.stubEnv("ASTORIE_API_KEY", "env-key-not-real");
    vi.stubEnv("ASTORIE_BASE_URL", "http://sdk-test.invalid");
    const c = new Astorie();
    expect(JSON.stringify(c)).not.toContain("env-key-not-real");
    expect(String(Object.values(c))).not.toContain("env-key-not-real");
  });

  it.each(["", ".", ".."])("refuses path segment %j", (bad) => {
    const c = client(() => json({}));
    expect(() => c.getJob(bad)).toThrow(AstorieError);
  });

  it("keeps a slash inside its segment", async () => {
    const paths: string[] = [];
    await client((url) => {
      paths.push(url.pathname);
      return json(JOB);
    }).getJob("../balance");
    expect(paths).toEqual(["/v1/jobs/..%2Fbalance"]);
  });

  it("types and retries request timeouts and keeps the key", async () => {
    let calls = 0;
    const c = client(
      () => {
        calls++;
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      },
      { maxRetries: 1 },
    );
    const error = await c.submit("demo/image-v1", { prompt: "a" }, { maxChargeAmount: "1.000000" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(APITimeoutError);
    expect((error as APITimeoutError).idempotencyKey).toBeTruthy();
    expect(calls).toBe(2);
  });

  it("bounds the storage PUT by uploadTimeoutMs, not the API request timeout", async () => {
    const allocation = {
      object: "input_file_upload",
      file_id: "file_1",
      upload: { method: "PUT", url: "https://uploads.example.invalid/file_1", headers: { "Content-Type": "image/png" } },
    };
    // Storage answers after 150 ms, well past the 50 ms API timeout; aborts are honoured.
    const slowStorage = (url: URL, init: RequestInit) =>
      url.host !== "uploads.example.invalid"
        ? json(allocation, 201)
        : new Promise<Response>((resolve, reject) => {
            const timer = setTimeout(() => resolve(new Response(null, { status: 200 })), 150);
            init.signal?.addEventListener("abort", () => {
              clearTimeout(timer);
              reject(init.signal!.reason);
            });
          });
    const options = { filename: "a.png", mimeType: "image/png" };
    const upload = (c: Astorie, extra = {}) => c.uploadFile(new Uint8Array(8), { ...options, ...extra });

    const roomy = client(slowStorage, { timeoutMs: 50, maxRetries: 0 });
    expect((await upload(roomy)).file.file_id).toBe("file_1");

    const tight = client(slowStorage, { timeoutMs: 50, uploadTimeoutMs: 50, maxRetries: 0 });
    await expect(upload(tight)).rejects.toBeInstanceOf(APITimeoutError);
    expect((await upload(tight, { timeoutMs: 1_000 })).file.file_id).toBe("file_1");
  });

  it("derives every status error from APIStatusError", () => {
    for (const name of [
      "InvalidRequestError",
      "AuthenticationError",
      "PaymentRequiredError",
      "InsufficientFundsError",
      "PermissionDeniedError",
      "NotFoundError",
      "ConflictError",
      "IdempotencyKeyConflictError",
      "JobNotCancelableError",
      "GoneError",
      "RateLimitError",
      "ServerError",
    ] as const) {
      expect(sdk[name].prototype).toBeInstanceOf(APIStatusError);
    }
  });
});

describe("request id on status errors", () => {
  const getJob = (response: Response) => client(() => response, { maxRetries: 0 }).getJob("job_1").catch((e: unknown) => e);

  it("reads it from the JSON body and ends the message with it", async () => {
    const error = await getJob(
      new Response(JSON.stringify({ error: { code: "not_found", message: "No such job." }, request_id: "req_body" }), {
        status: 404,
        headers: { "content-type": "application/json", "x-request-id": "req_header" },
      }),
    );
    expect(error).toBeInstanceOf(APIStatusError);
    expect((error as APIStatusError).requestId).toBe("req_body");
    expect((error as APIStatusError).message).toBe("No such job. (request_id req_body)");
  });

  it("falls back to the X-Request-Id header when the body is not JSON", async () => {
    const error = await getJob(new Response("Bad gateway", { status: 404, headers: { "x-request-id": "req_header" } }));
    expect((error as APIStatusError).requestId).toBe("req_header");
    expect((error as APIStatusError).message).toBe("HTTP 404 (request_id req_header)");
  });

  it("leaves the message alone when no id is known", async () => {
    const error = await getJob(new Response("Bad gateway", { status: 404 }));
    expect((error as APIStatusError).message).toBe("HTTP 404");
  });
});
