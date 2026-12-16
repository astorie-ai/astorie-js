// Run from a clean consumer project that installed the packed tarball (not workspace sources):
//   copy this file into the consumer, then
//   ASTORIE_BASE_URL=http://127.0.0.1:4010 ASTORIE_API_KEY=test-key-not-real node consumer-smoke.mjs
// Checks the ESM and CJS entry points expose the same API, then walks the image, video, cancel
// and error flows against a running /v1 server (stub or the api-mock server).
import assert from "node:assert/strict";
import { createRequire } from "node:module";

import * as esm from "@astorie/client";

const cjs = createRequire(import.meta.url)("@astorie/client");
const NAMES = ["Astorie", "AstorieError", "APIStatusError", "JobNotCancelableError", "WaitTimeoutError", "TERMINAL_STATUSES", "VERSION"];
for (const name of NAMES) {
  assert.ok(esm[name], `ESM export ${name}`);
  assert.ok(cjs[name], `CJS export ${name}`);
}
assert.equal(esm.VERSION, cjs.VERSION);

const client = new esm.Astorie();
const ceiling = { maxChargeAmount: "1.000000" };
const fast = { timeoutMs: 20_000, pollIntervalMs: 50 };

const models = await client.listModels();
assert.ok(models.data.length > 0, "listModels");
const quote = await client.quote("demo/image-v1", { prompt: "smoke", size: "1024x1024" });
assert.equal(quote.object, "quote");

const image = await client.run("demo/image-v1", { prompt: "smoke", size: "1024x1024" }, { ...ceiling, ...fast });
assert.equal(image.job.status, "succeeded");
assert.ok(image.idempotencyKey);

const video = await client.run("demo/video-v1", { prompt: "smoke", duration_seconds: 5, aspect_ratio: "16:9" }, { ...ceiling, ...fast });
assert.equal(video.job.status, "succeeded");

const hanging = await client.submit("demo/image-v1", { prompt: "smoke __timeout__", size: "1024x1024" }, ceiling);
await new Promise((resolve) => setTimeout(resolve, 150));
assert.equal((await client.cancel(hanging.job.id)).status, "cancel_requested");
assert.equal((await client.wait(hanging.job.id, fast)).status, "canceled");

await assert.rejects(client.cancel(image.job.id), (e) => e instanceof cjs.JobNotCancelableError || e instanceof esm.JobNotCancelableError);
await assert.rejects(client.submit("demo/image-v1", { size: "1024x1024" }, ceiling), esm.InvalidRequestError);

console.log(`consumer smoke PASS on node ${process.version} with @astorie/client ${esm.VERSION}`);
