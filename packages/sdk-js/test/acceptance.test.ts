// Launch-plan acceptance for the SDK tasks, on the models those
// tasks name, against the api-mock server (packages/api-mock). Needs ASTORIE_E2E_BASE_URL (and
// ASTORIE_E2E_API_KEY); skipped otherwise, because the local stub has no launch models, files or
// account limits. Run it on its own: it fills the account's active-job slots, so a parallel
// suite against the same mock would make the queued-cancel check flaky.
import { beforeAll, describe, expect, it } from "vitest";

import { Astorie, JobNotCancelableError, WaitTimeoutError, type Job } from "../src/index";

const BASE_URL = process.env.ASTORIE_E2E_BASE_URL;
const API_KEY = process.env.ASTORIE_E2E_API_KEY ?? "test-key-not-real";
const IMAGE = "google/nano-banana-2";
const VIDEO = "bytedance/seedance-2.0-fast";
const IMAGE_INPUT = { prompt: "A red chair on a white background", aspect_ratio: "1:1", resolution: "1K", output_format: "png" };
const VIDEO_INPUT = { operation: "text_to_video", prompt: "Waves at night" };
const CEILING = { maxChargeAmount: "1.000000" };
const WAIT = { pollIntervalMs: 100, timeoutMs: 30_000 };
// Smallest valid PNG header bytes; the mock checks size and Content-Type, not pixels.
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

const isPng = (bytes: Uint8Array) => bytes[0] === 0x89 && String.fromCharCode(...bytes.slice(1, 4)) === "PNG";
const isMp4 = (bytes: Uint8Array) => String.fromCharCode(...bytes.slice(4, 8)) === "ftyp";

const newClient = () => new Astorie({ apiKey: API_KEY, baseURL: BASE_URL! });

async function waitForStatus(client: Astorie, jobId: string, status: string): Promise<Job> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const job = await client.getJob(jobId);
    if (job.status === status) return job;
    if (Date.now() > deadline) throw new Error(`job ${jobId} never reached ${status} (last ${job.status})`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

describe.runIf(Boolean(BASE_URL))("launch-plan acceptance against the mock", { timeout: 60_000 }, () => {
  // Created in beforeAll: the describe body still runs while the suite is skipped.
  let client: Astorie;
  beforeAll(() => {
    client = newClient();
  });

  it("image on google/nano-banana-2: quote, submit, wait, result URL, download", async () => {
    const quote = await client.quote(IMAGE, IMAGE_INPUT);
    expect(quote.max_charge_amount).toBeTruthy();
    const { job } = await client.run(IMAGE, IMAGE_INPUT, { ...CEILING, ...WAIT });
    expect(job.status).toBe("succeeded");
    const asset = job.output.assets[0]!;
    console.log(`image result URL: ${asset.url}`);
    expect(isPng(await client.downloadAsset(asset))).toBe(true);
  });

  it("video with an uploaded input on bytedance/seedance-2.0-fast, downloaded", async () => {
    const { file } = await client.uploadFile(PNG, { filename: "first-frame.png", mimeType: "image/png" });
    const input = { operation: "image_to_video", prompt: "The chair turns slowly", images: [{ file_id: file.file_id }] };
    const { job } = await client.run(VIDEO, input, { ...CEILING, ...WAIT });
    expect(job.status).toBe("succeeded");
    console.log(`video result URL: ${job.output.assets[0]!.url}`);
    expect(isMp4(await client.downloadAsset(job.output.assets[0]!))).toBe(true);
  });

  it("cancel while queued: canceled, reservation released, nothing charged", async () => {
    const limits = (await client.getAccount()).limits as { max_active_jobs?: number } | undefined;
    const slots = limits?.max_active_jobs ?? 2;
    const blockers = [];
    for (let i = 0; i < slots; i++) {
      blockers.push((await client.submit(VIDEO, { ...VIDEO_INPUT, prompt: "hold a slot __timeout__" }, CEILING)).job);
    }
    try {
      const { job } = await client.submit(VIDEO, VIDEO_INPUT, CEILING);
      expect([job.status, job.wait_reason]).toEqual(["queued", "account_capacity"]);
      await client.cancel(job.id);
      const final = await client.wait(job.id, WAIT);
      expect(final.status).toBe("canceled");
      expect([final.billing.state, final.billing.charged_amount]).toEqual(["released", "0.000000"]);
    } finally {
      for (const blocker of blockers) {
        await client.cancel(blocker.id);
        await client.wait(blocker.id, WAIT);
      }
    }
  });

  it("cancel while running: the server's reported outcome, nothing left reserved", async () => {
    const { job } = await client.submit(VIDEO, { ...VIDEO_INPUT, prompt: "runs until cancelled __timeout__" }, CEILING);
    await waitForStatus(client, job.id, "running");
    const requested = await client.cancel(job.id);
    expect(requested.status).toBe("cancel_requested");
    const final = await client.wait(job.id, WAIT);
    expect(final.status).toBe("canceled");
    expect(final.billing.state).not.toBe("reserved");
  });

  it("cancel after success: the too-late outcome, and the result is still available", async () => {
    const { job } = await client.run(IMAGE, IMAGE_INPUT, { ...CEILING, ...WAIT });
    await expect(client.cancel(job.id)).rejects.toBeInstanceOf(JobNotCancelableError);
    const after = await client.getJob(job.id);
    expect([after.status, after.output.availability]).toEqual(["succeeded", "available"]);
    expect(isPng(await client.downloadAsset(after.output.assets[0]!))).toBe(true);
  });

  it("local wait timeout keeps the job; a second client instance resumes it by job ID", async () => {
    const { job, idempotencyKey } = await client.submit(VIDEO, VIDEO_INPUT, CEILING);
    const error = await client.wait(job.id, { pollIntervalMs: 50, timeoutMs: 200 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(WaitTimeoutError);
    expect((error as WaitTimeoutError).jobId).toBe(job.id);
    const resumed = await newClient().wait(job.id, WAIT);
    expect([resumed.id, resumed.status]).toEqual([job.id, "succeeded"]);
    // The same key still names the same job: resuming never bought a second one.
    const replay = await newClient().submit(VIDEO, VIDEO_INPUT, { ...CEILING, idempotencyKey });
    expect([replay.replayed, replay.job.id]).toEqual([true, job.id]);
  });
});
