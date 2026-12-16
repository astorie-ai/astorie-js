// Image, video, cancel, error and recovery flows over real HTTP. Targets ASTORIE_E2E_BASE_URL
// when set (the /v1 mock, packages/api-mock), otherwise spawns
// packages/sdk-fixtures/stub-server.mjs. Prompt tokens follow the api-mock spec, so the same tests
// run against either. The spend_limit_required check needs an account with no standing limit:
// start the mock with MOCK_PER_REQUEST_SPEND_LIMIT=none.
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  Astorie,
  AuthenticationError,
  IdempotencyKeyConflictError,
  InvalidRequestError,
  JobNotCancelableError,
  NotFoundError,
  PaymentRequiredError,
  RateLimitError,
  ServerError,
  WaitTimeoutError,
} from "../src/index";

const IMAGE = "demo/image-v1";
const VIDEO = "demo/video-v1";
const IMAGE_INPUT = { prompt: "A red chair on a white background", size: "1024x1024" };
const VIDEO_INPUT = { prompt: "Waves at night", duration_seconds: 5, aspect_ratio: "16:9" };
const CEILING = { maxChargeAmount: "1.000000" };
const FAST = { pollIntervalMs: 50, timeoutMs: 10_000 };
const API_KEY = process.env.ASTORIE_E2E_API_KEY ?? "test-key-not-real";

let stub: ChildProcess | undefined;
let baseURL: string;
let client: Astorie;

beforeAll(async () => {
  baseURL = process.env.ASTORIE_E2E_BASE_URL ?? "";
  if (!baseURL) {
    const server = fileURLToPath(new URL("../../sdk-fixtures/stub-server.mjs", import.meta.url));
    stub = spawn(process.execPath, [server, "--port", "0"], { stdio: ["ignore", "pipe", "inherit"] });
    const line: string = await new Promise((resolve) => createInterface({ input: stub!.stdout! }).once("line", resolve));
    expect(line).toMatch(/^listening on /);
    baseURL = line.replace("listening on ", "").trim();
  }
  client = new Astorie({ apiKey: API_KEY, baseURL });
});

afterAll(() => {
  stub?.kill();
});

async function waitForStatus(jobId: string, status: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while ((await client.getJob(jobId)).status !== status) {
    if (Date.now() > deadline) throw new Error(`job never reached ${status}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

// A real mock runs jobs in seconds (packages/api-mock: 1.5 s per step), beyond vitest's 5 s default.
describe("against /v1", { timeout: 30_000 }, () => {
  it("smoke: lists models and fetches a quote", async () => {
    const models = await client.listModels();
    expect(models.data.map((m) => m.id)).toContain(IMAGE);
    const quote = await client.quote(IMAGE, IMAGE_INPUT);
    expect(quote.object).toBe("quote");
    expect((await client.getModel(IMAGE)).object).toBe("model_capabilities");
  });

  it("reads capabilities for every enabled model ID, slashes included; unknown IDs are 404", async () => {
    for (const { id } of (await client.listModels()).data.filter((m) => m.enabled)) {
      expect((await client.getModel(id)).model.id, id).toBe(id);
    }
    await expect(client.getModel("demo/no-such-model")).rejects.toBeInstanceOf(NotFoundError);
  });

  it("completes an image job", async () => {
    const submission = await client.submit(IMAGE, IMAGE_INPUT, CEILING);
    expect(submission.job.status).toBe("queued");
    expect(submission.idempotencyKey).toBeTruthy();
    const job = await client.wait(submission.job.id, FAST);
    expect(job.status).toBe("succeeded");
    expect(job.output.assets[0]?.type).toBe("image");
    expect(job.billing.state).toBe("settled");
  });

  it("completes a video job with run()", async () => {
    const result = await client.run(VIDEO, VIDEO_INPUT, { ...CEILING, timeoutMs: 20_000, pollIntervalMs: 100 });
    expect(result.job.status).toBe("succeeded");
    expect(result.job.output.assets[0]?.type).toBe("video");
  });

  it("submits against a quote", async () => {
    const quote = await client.quote(IMAGE, IMAGE_INPUT);
    const submission = await client.submit(IMAGE, IMAGE_INPUT, { quoteId: quote.id });
    expect(submission.job.billing.quote_id).toBe(quote.id);
  });

  it("records cancel intent, then reads the outcome", async () => {
    const { job } = await client.submit(VIDEO, { ...VIDEO_INPUT, prompt: "never ends __timeout__" }, CEILING);
    await waitForStatus(job.id, "running");
    expect((await client.cancel(job.id)).status).toBe("cancel_requested");
    expect((await client.wait(job.id, FAST)).status).toBe("canceled");
    expect((await client.cancel(job.id)).status).toBe("canceled");
  });

  it("raises JobNotCancelableError after success", async () => {
    const { job } = await client.run(IMAGE, IMAGE_INPUT, { ...CEILING, ...FAST });
    const error = await client.cancel(job.id).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(JobNotCancelableError);
    expect((error as JobNotCancelableError).jobId).toBe(job.id);
  });

  it("times out locally without cancelling", async () => {
    const { job } = await client.submit(IMAGE, { ...IMAGE_INPUT, prompt: "hang __timeout__" }, CEILING);
    const error = await client.wait(job.id, { timeoutMs: 300, pollIntervalMs: 50 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(WaitTimeoutError);
    expect((error as WaitTimeoutError).jobId).toBe(job.id);
    expect(["queued", "running"]).toContain((await client.getJob(job.id)).status);
    await client.cancel(job.id);
  });

  it.each([
    ["__fail__", "generation_failed"],
    ["__bad__", "invalid_input"],
  ])("returns a failed job (%s) without resubmitting", async (token, code) => {
    const { job } = await client.run(IMAGE, { ...IMAGE_INPUT, prompt: `boom ${token}` }, { ...CEILING, ...FAST });
    expect(job.status).toBe("failed");
    expect(job.error?.code).toBe(code);
    const listed = (await client.listJobs({ limit: 100 })).data.filter((j) => j.id === job.id);
    expect(listed).toHaveLength(1);
  });

  it("replays the same key and rejects a different body", async () => {
    const idempotencyKey = `e2e-${randomUUID()}`;
    const first = await client.submit(IMAGE, IMAGE_INPUT, { ...CEILING, idempotencyKey });
    const again = await client.submit(IMAGE, IMAGE_INPUT, { ...CEILING, idempotencyKey });
    expect(again.job.id).toBe(first.job.id);
    expect([first.replayed, again.replayed]).toEqual([false, true]);
    await expect(
      client.submit(IMAGE, { ...IMAGE_INPUT, prompt: "different" }, { ...CEILING, idempotencyKey }),
    ).rejects.toBeInstanceOf(IdempotencyKeyConflictError);
  });

  // The stub has no /v1/files; the api-mock server does, with an image_to_image model taking
  // `images: [{ file_id }]` (packages/api-mock/src/catalog.mjs).
  it.runIf(Boolean(process.env.ASTORIE_E2E_BASE_URL))("uploads an input file and uses it in a job", async () => {
    const bytes = new Uint8Array(64).fill(7);
    const options = { filename: "reference.png", mimeType: "image/png" };
    const uploaded = await client.uploadFile(bytes, options);
    const fileId = uploaded.file.file_id;
    expect(fileId).toMatch(/^file_/);
    // Recovering with the same key: the allocation replays and the write-once 412 is success.
    const again = await client.uploadFile(bytes, { ...options, idempotencyKey: uploaded.idempotencyKey });
    expect([again.replayed, again.file.file_id]).toEqual([true, fileId]);
    const input = { operation: "image_to_image", prompt: "Same chair, in blue", images: [{ file_id: fileId }] };
    const result = await client.run("google/nano-banana-2", input, { ...CEILING, ...FAST });
    expect(result.job.status).toBe("succeeded");
  });

  it("types queue_full and unavailable as retryable rejections", async () => {
    const noRetry = new Astorie({ apiKey: API_KEY, baseURL, maxRetries: 0 });
    const full = await noRetry.submit(IMAGE, { ...IMAGE_INPUT, prompt: "busy __queue_full__" }, CEILING).catch((e: unknown) => e);
    expect(full).toBeInstanceOf(RateLimitError);
    expect(full).toMatchObject({ code: "queue_full", retryable: true, retryAfterSeconds: 2 });
    expect((full as RateLimitError).idempotencyKey).toBeTruthy();
    const down = await noRetry.submit(IMAGE, { ...IMAGE_INPUT, prompt: "down __unavailable__" }, CEILING).catch((e: unknown) => e);
    expect(down).toBeInstanceOf(ServerError);
    expect(down).toMatchObject({ code: "service_unavailable", retryable: true });
  });

  it("types rejections and carries request IDs", async () => {
    const missingPrompt = await client.submit(IMAGE, { size: "1024x1024" }, CEILING).catch((e: unknown) => e);
    expect(missingPrompt).toBeInstanceOf(InvalidRequestError);
    expect(missingPrompt).toMatchObject({ code: "invalid_input", requestId: expect.any(String) });
    await expect(client.submit(IMAGE, IMAGE_INPUT)).rejects.toMatchObject({ code: "spend_limit_required" });
    const tooLow = await client.submit(IMAGE, IMAGE_INPUT, { maxChargeAmount: "0.000001" }).catch((e: unknown) => e);
    expect(tooLow).toBeInstanceOf(PaymentRequiredError);
    expect(tooLow).toMatchObject({ code: "price_limit_exceeded" });
    await expect(client.getJob("job_does_not_exist")).rejects.toBeInstanceOf(NotFoundError);
  });

  it("types an unauthorized call", async () => {
    const anonymous = new Astorie({ baseURL, auth: () => ({}) });
    await expect(anonymous.getBalance()).rejects.toBeInstanceOf(AuthenticationError);
  });
});
